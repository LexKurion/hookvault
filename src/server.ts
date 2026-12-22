import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { renderDashboardHtml } from "./dashboard.ts";
import { verifySourceRequest } from "./signatures.ts";
import type { EventStore } from "./store.ts";
import type { EventStatus, HookVaultConfig } from "./types.ts";
import type { DeliveryWorker } from "./worker.ts";

const VALID_STATUSES: readonly EventStatus[] = ["pending", "retrying", "delivered", "dead_letter"];
const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
]);

class PayloadTooLargeError extends Error {
  constructor() {
    super("Payload too large");
    this.name = "PayloadTooLargeError";
  }
}

function readBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<string> {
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
        resolve(Buffer.concat(chunks).toString("utf8"));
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

function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function isAdminAuthorized(req: IncomingMessage, config: HookVaultConfig): boolean {
  if (!config.adminToken) return true;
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
        const idemHeader = (source.idempotencyHeader ?? "x-idempotency-key").toLowerCase();
        const idempotencyKey = headers[idemHeader] ?? headers["x-github-delivery"] ?? null;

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
        sendJson(res, 401, { error: "Unauthorized" });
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
        const events = store.listEvents({
          status: statusParam ? (statusParam as EventStatus) : undefined,
          source,
          limit: Number.isFinite(limit) ? limit : undefined,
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
