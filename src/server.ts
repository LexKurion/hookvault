import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { renderDashboardHtml } from "./dashboard.ts";
import { verifySourceRequest } from "./signatures.ts";
import type { EventStore } from "./store.ts";
import type { EventStatus, HookVaultConfig } from "./types.ts";
import type { DeliveryWorker } from "./worker.ts";

function readBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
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

function normalizeHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

function isAdminAuthorized(req: IncomingMessage, config: HookVaultConfig): boolean {
  if (!config.adminToken) return true;
  const auth = req.headers.authorization;
  return auth === `Bearer ${config.adminToken}`;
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
        const sourceName = decodeURIComponent(path.slice("/ingest/".length));
        const source = config.sources[sourceName];
        if (!source) {
          sendJson(res, 404, { error: `Unknown source "${sourceName}"` });
          return;
        }

        const rawBody = await readBody(req);
        const verification = verifySourceRequest(source, rawBody, req.headers);
        if (!verification.valid) {
          sendJson(res, 401, { error: verification.reason ?? "Signature verification failed" });
          return;
        }

        const headers = normalizeHeaders(req);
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
        const status = url.searchParams.get("status") as EventStatus | null;
        const source = url.searchParams.get("source") ?? undefined;
        const limitParam = url.searchParams.get("limit");
        const limit = limitParam ? Number(limitParam) : undefined;
        const events = store.listEvents({
          status: status || undefined,
          source,
          limit: Number.isFinite(limit) ? limit : undefined,
        });
        sendJson(res, 200, { events });
        return;
      }

      const replayMatch = path.match(/^\/api\/events\/([^/]+)\/replay$/);
      if (method === "POST" && replayMatch) {
        const eventId = decodeURIComponent(replayMatch[1]);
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
        const eventId = decodeURIComponent(detailMatch[1]);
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
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
}
