import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { validateHookVaultConfig } from "../src/config.ts";
import { createHookVaultServer } from "../src/server.ts";
import { EventStore } from "../src/store.ts";
import type { HookVaultConfig, SourceConfig } from "../src/types.ts";
import { DeliveryWorker } from "../src/worker.ts";

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A destination, a gateway with one source "app" pointing at it, and a count of what arrived. */
async function setup(source: Partial<SourceConfig> = {}) {
  const hits: string[] = [];
  const reply = { status: 200, delayMs: 0 };
  const target = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    req.on("end", () => setTimeout(() => res.writeHead(reply.status, { location: "/login" }).end(), reply.delayMs));
  });
  const targetUrl = await listen(target);
  const config: HookVaultConfig = {
    port: 0,
    host: "127.0.0.1",
    dbPath: ":memory:",
    sources: { app: { targetUrl, scheme: "none", maxAttempts: 1, ...source } },
  };
  const store = new EventStore(":memory:");
  const worker = new DeliveryWorker(config, store);
  const server = createHookVaultServer(config, store, worker);
  const baseUrl = await listen(server);
  const ingest = async (body: string, headers: Record<string, string> = {}) =>
    (await fetch(`${baseUrl}/ingest/app`, { method: "POST", body, headers })).json() as Promise<{ duplicate: boolean; eventId: string }>;
  const add = (body: string) => store.createEvent({ source: "app", headers: {}, body, maxAttempts: 1 }).event.id;
  const close = async () => {
    await worker.stop();
    server.close();
    target.close();
    store.close();
  };
  return { hits, reply, store, worker, ingest, add, close };
}

const hmac = (secret: string, data: string) => createHmac("sha256", secret).update(data).digest("hex");

describe("redirects", () => {
  it("counts a redirect as a failed delivery and does not follow it", async () => {
    const t = await setup();
    try {
      t.reply.status = 302;
      const event = await t.worker.deliverNow(t.add("x"));
      assert.equal(event?.status, "dead_letter");
      assert.equal(event?.lastError, "HTTP 302");
      assert.deepEqual(t.hits, ["POST /"]);
    } finally {
      await t.close();
    }
  });
});

describe("idempotency keys", () => {
  const stripe = (body: string) => {
    const at = Math.floor(Date.now() / 1000);
    return { "stripe-signature": `t=${at},v1=${hmac("whsec_test", `${at}.${body}`)}` };
  };

  it("deduplicates Stripe events by the id in the signed body", async () => {
    const t = await setup({ scheme: "stripe", secret: "whsec_test" });
    try {
      const body = '{"id":"evt_1"}';
      assert.equal((await t.ingest(body, stripe(body))).duplicate, false);
      assert.equal((await t.ingest(body, { ...stripe(body), "x-idempotency-key": "other" })).duplicate, true);
      assert.equal((await t.ingest('{"id":"evt_2"}', stripe('{"id":"evt_2"}'))).duplicate, false);
      for (const noId of ["not json", "null", '{"id":7}']) {
        assert.equal((await t.ingest(noId, stripe(noId))).duplicate, false, noId);
      }
    } finally {
      await t.close();
    }
  });

  it("uses GitHub's delivery id, not an added x-idempotency-key", async () => {
    const t = await setup({ scheme: "github", secret: "s" });
    try {
      const headers = { "x-hub-signature-256": `sha256=${hmac("s", "{}")}`, "x-github-delivery": "d1" };
      assert.equal((await t.ingest("{}", headers)).duplicate, false);
      assert.equal((await t.ingest("{}", { ...headers, "x-idempotency-key": "new" })).duplicate, true);
    } finally {
      await t.close();
    }
  });

  it("lets a configured idempotencyHeader win", async () => {
    const t = await setup({ scheme: "stripe", secret: "whsec_test", idempotencyHeader: "X-My-Key" });
    try {
      const body = '{"id":"evt_1"}';
      assert.equal((await t.ingest(body, { ...stripe(body), "x-my-key": "a" })).duplicate, false);
      assert.equal((await t.ingest(body, { ...stripe(body), "x-my-key": "b" })).duplicate, false);
      assert.equal((await t.ingest(body, { ...stripe(body), "x-my-key": "a" })).duplicate, true);
    } finally {
      await t.close();
    }
  });
});

describe("replay", () => {
  it("does not send an event again while it is being delivered", async () => {
    const t = await setup();
    try {
      t.reply.delayMs = 50;
      const id = t.add("x");
      const [first, second] = await Promise.all([t.worker.deliverNow(id), t.worker.replayEvent(id)]);
      assert.equal(t.hits.length, 1);
      assert.equal(first?.status, "delivered");
      assert.equal(second?.status, "delivered");
      // Once it is done, a replay sends it again.
      await t.worker.replayEvent(id);
      assert.equal(t.hits.length, 2);
    } finally {
      await t.close();
    }
  });

  it("sends each dead letter once when two replays overlap", async () => {
    const t = await setup();
    try {
      t.reply.status = 500;
      for (const body of ["a", "b", "c"]) await t.worker.deliverNow(t.add(body));
      t.hits.length = 0;
      await Promise.all([t.worker.replayDeadLetters(), t.worker.replayDeadLetters()]);
      assert.equal(t.hits.length, 3);
    } finally {
      await t.close();
    }
  });

  it("replays more than 200 dead letters, each once even if it fails again", async () => {
    const t = await setup();
    try {
      for (let i = 0; i < 205; i += 1) {
        t.store.recordAttempt({ eventId: t.add(`${i}`), attemptNumber: 1, statusCode: 500, responseBody: null, error: "HTTP 500", durationMs: 0, newStatus: "dead_letter", nextAttemptAt: null });
      }
      t.reply.status = 500;
      assert.equal((await t.worker.replayDeadLetters()).length, 205);
      assert.equal(t.hits.length, 205);
    } finally {
      await t.close();
    }
  });
});

describe("forwardHeaders", () => {
  it("refuses headers whose value is redacted", () => {
    for (const header of ["Authorization", "proxy-authorization", "cookie", "set-cookie"]) {
      assert.throws(
        () => validateHookVaultConfig({ sources: { app: { targetUrl: "http://127.0.0.1:1", scheme: "none", forwardHeaders: [header] } } }),
        /cannot include/,
        header,
      );
    }
  });
});
