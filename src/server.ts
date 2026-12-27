import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { SENSITIVE_HEADERS } from "./config.ts";
import { renderDashboardHtml } from "./dashboard.ts";
import { verifySourceRequest } from "./signatures.ts";
import type { EventStore } from "./store.ts";
import type { EventStatus, HookVaultConfig, SourceConfig } from "./types.ts";
import type { DeliveryWorker } from "./worker.ts";

const VALID_STATUSES: readonly EventStatus[] = ["pending", "retrying", "delivered", "dead_letter"];

class PayloadTooLargeError extends Error {
  constructor() {
    super("Payload too large");
    this.name = "PayloadTooLargeError";
  }
}

function readBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        reject(new PayloadTooLargeError());
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function normalizeAndRedactHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    out[lower] = SENSITIVE_HEADERS.has(lower)
      ? "[REDACTED]"
      : Array.isArray(v)
        ? v.join(", ")
        : v;
  }
  return out;
}

function stripeEventId(rawBody: Buffer): string | null {
  try {
    const id = (JSON.parse(rawBody.toString("utf8")) as { id?: unknown } | null)?.id;
    return typeof id === "string" && id !== "" ? id : null;
  } catch {
    return null;
  }
}

/** Call only on a verified request: the Stripe id is taken from the signed body. */
function idempotencyKeyFor(source: SourceConfig, headers: Record<string, string>, rawBody: Buffer): string | null {
  const configured = source.idempotencyHeader ? headers[source.idempotencyHeader.toLowerCase()] : undefined;
  if (configured !== undefined) return configured;
  if (source.scheme === "stripe") return stripeEventId(rawBody);
  if (source.scheme === "github") return headers["x-github-delivery"] ?? null;
  const header = (source.idempotencyHeader ?? "x-idempotency-key").toLowerCase();
  return headers[header] ?? headers["x-github-delivery"] ?? null;
}

function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Without a token, only this machine may use the admin API, and no other website through its browser. */
function isLocalRequest(req: IncomingMessage): boolean {
  if (!LOOPBACK_ADDRESSES.has(req.socket.remoteAddress ?? "")) return false;
  const host = `http://${req.headers.host ?? ""}`;
  if (!URL.canParse(host) || !LOOPBACK_HOSTS.has(new URL(host).hostname)) return false;
  const origin = req.headers.origin;
  return origin === undefined || origin === new URL(host).origin;
}

function isAdminAuthorized(req: IncomingMessage, config: HookVaultConfig): boolean {
  if (!config.adminToken) return isLocalRequest(req);
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return false;
  const expected = Buffer.from(`Bearer ${config.adminToken}`, "utf8");
  const actual = Buffer.from(auth, "utf8");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

export function createHookVaultServer(
  config: HookVaultConfig,
  store: EventStore,
  worker: DeliveryWorker,
): Server {
  return createServer(async (req, res) => {
    try {
      if (!URL.canParse(req.url ?? "/", "http://127.0.0.1")) {
        sendJson(res, 400, { error: "Malformed request URL" });
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = req.method ?? "GET";
      const path = url.pathname;

      if (method === "GET" && path === "/health") {
        sendJson(res, 200, { ok: true, stats: store.getStats() });
        return;
      }

      if (method === "GET" && path === "/") {
        const html = renderDashboardHtml();
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      if (method === "POST" && path.startsWith("/ingest/")) {
        const sourceName = safeDecodeURIComponent(path.slice("/ingest/".length));
        if (sourceName === null) {
          sendJson(res, 400, { error: "Malformed source path encoding" });
          return;
        }
        if (!Object.hasOwn(config.sources, sourceName)) {
          sendJson(res, 404, { error: `Unknown source "${sourceName}"` });
          return;
        }
        const source = config.sources[sourceName];

        const rawBody = await readBody(req);
        const verification = verifySourceRequest(source, rawBody, req.headers);
        if (!verification.valid) {
          sendJson(res, 401, { error: verification.reason ?? "Signature verification failed" });
          return;
        }

        const headers = normalizeAndRedactHeaders(req);
        const idempotencyKey = idempotencyKeyFor(source, headers, rawBody);

        const { event, duplicate } = store.createEvent({
          source: sourceName,
          idempotencyKey,
          headers,
          body: rawBody,
          maxAttempts: source.maxAttempts ?? 3,
        });

        if (!duplicate) {
          worker.schedule(event.id, 0);
        }

        sendJson(res, duplicate ? 200 : 202, {
          accepted: true,
          duplicate,
          eventId: event.id,
          status: event.status,
        });
        return;
      }

      if (!isAdminAuthorized(req, config)) {
        sendJson(res, 401, {
          error: config.adminToken
            ? "Unauthorized"
            : "Unauthorized: without an adminToken the admin API only answers requests from this machine",
        });
        return;
      }

      if (method === "GET" && path === "/api/stats") {
        sendJson(res, 200, store.getStats());
        return;
      }

      if (method === "GET" && path === "/api/events") {
        const statusParam = url.searchParams.get("status");
        if (statusParam !== null && statusParam !== "" && !VALID_STATUSES.includes(statusParam as EventStatus)) {
          sendJson(res, 400, {
            error: `Invalid status "${statusParam}". Must be one of: ${VALID_STATUSES.join(", ")}`,
          });
          return;
        }
        const source = url.searchParams.get("source") ?? undefined;
        const limitParam = url.searchParams.get("limit");
        const limit = limitParam ? Number(limitParam) : undefined;
        if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
          return sendJson(res, 400, { error: "limit must be a positive integer" });
        }
        const events = store.listEvents({
          status: statusParam ? (statusParam as EventStatus) : undefined,
          source,
          limit,
        });
        sendJson(res, 200, { events });
        return;
      }

      const replayMatch = path.match(/^\/api\/events\/([^/]+)\/replay$/);
      if (method === "POST" && replayMatch) {
        const eventId = safeDecodeURIComponent(replayMatch[1]);
        if (eventId === null) {
          sendJson(res, 400, { error: "Malformed event ID encoding" });
          return;
        }
        const updated = await worker.replayEvent(eventId);
        if (!updated) {
          sendJson(res, 404, { error: "Event not found" });
          return;
        }
        sendJson(res, 200, { event: updated, attempts: store.getAttempts(eventId) });
        return;
      }

      const detailMatch = path.match(/^\/api\/events\/([^/]+)$/);
      if (method === "GET" && detailMatch) {
        const eventId = safeDecodeURIComponent(detailMatch[1]);
        if (eventId === null) {
          sendJson(res, 400, { error: "Malformed event ID encoding" });
          return;
        }
        const event = store.getEvent(eventId);
        if (!event) {
          sendJson(res, 404, { error: "Event not found" });
          return;
        }
        sendJson(res, 200, { event, attempts: store.getAttempts(eventId) });
        return;
      }

      if (method === "POST" && path === "/api/dlq/replay") {
        const replayed = await worker.replayDeadLetters();
        sendJson(res, 200, { count: replayed.length, events: replayed });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err: unknown) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: err.message });
        return;
      }
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
}
