import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createHookVaultServer } from "../src/server.ts";
import { EventStore } from "../src/store.ts";
import type { HookVaultConfig } from "../src/types.ts";
import { DeliveryWorker } from "../src/worker.ts";

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

describe("HookVault end-to-end", () => {
  it("ingests signed webhook, retries on 500, promotes to DLQ, then replays after recovery", async () => {
    let downstreamHealthy = false;
    let receivedCount = 0;

    const downstream = createServer((req, res) => {
      receivedCount += 1;
      req.resume();
      if (!downstreamHealthy) {
        res.writeHead(500);
        res.end("down");
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });

    const downstreamUrl = await listen(downstream);
    const secret = "gh_test_secret";

    const config: HookVaultConfig = {
      sources: {
        github: {
          targetUrl: `${downstreamUrl}/hook`,
          scheme: "github",
          secret,
          maxAttempts: 2,
          backoffBaseMs: 30,
          timeoutMs: 2000,
        },
      },
    };

    const store = new EventStore(":memory:");
    const worker = new DeliveryWorker(config, store);
    const server = createHookVaultServer(config, store, worker);
    const baseUrl = await listen(server);

    try {
      const payload = JSON.stringify({ action: "opened" });
      const badRes = await fetch(`${baseUrl}/ingest/github`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=invalid" },
        body: payload,
      });
      assert.equal(badRes.status, 401);

      const sig = `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
      const goodRes = await fetch(`${baseUrl}/ingest/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": sig,
          "x-github-delivery": "delivery-1",
        },
        body: payload,
      });
      assert.equal(goodRes.status, 202);
      const { eventId } = (await goodRes.json()) as { eventId: string };

      // Duplicate idempotency key returns 200 and same eventId
      const dupRes = await fetch(`${baseUrl}/ingest/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": sig,
          "x-github-delivery": "delivery-1",
        },
        body: payload,
      });
      assert.equal(dupRes.status, 200);
      const dupBody = (await dupRes.json()) as { duplicate: boolean; eventId: string };
      assert.equal(dupBody.duplicate, true);
      assert.equal(dupBody.eventId, eventId);

      // Wait for retry + DLQ promotion
      await waitFor(() => store.getEvent(eventId)?.status === "dead_letter");
      assert.equal(store.getEvent(eventId)?.attempts, 2);
      assert.equal(receivedCount, 2);

      // Downstream recovers -> replay succeeds
      downstreamHealthy = true;
      const replayRes = await fetch(`${baseUrl}/api/events/${eventId}/replay`, { method: "POST" });
      assert.equal(replayRes.status, 200);
      const replayBody = (await replayRes.json()) as { event: { status: string; attempts: number } };
      assert.equal(replayBody.event.status, "delivered");
      assert.equal(replayBody.event.attempts, 3);

      // Dashboard HTML renders
      const html = await fetch(`${baseUrl}/`).then((r) => r.text());
      assert.ok(html.includes("HookVault"));
    } finally {
      worker.stop();
      await closeServer(server);
      await closeServer(downstream);
      store.close();
    }
  });
});
