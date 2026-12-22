import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { EventStore } from "../src/store.ts";
import { createHookVaultServer } from "../src/server.ts";
import { DeliveryWorker } from "../src/worker.ts";
import type { HookVaultConfig } from "../src/types.ts";

const CLI = fileURLToPath(new URL("../bin/hookvault.ts", import.meta.url));

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Destination that records the exact bytes it receives. */
async function sink(): Promise<{ server: Server; url: string; bodies: Buffer[]; reply: { status: number; delayMs: number } }> {
  const bodies: Buffer[] = [];
  const reply = { status: 200, delayMs: 0 };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks));
      setTimeout(() => res.writeHead(reply.status).end(), reply.delayMs);
    });
  });
  return { server, url: await listen(server), bodies, reply };
}

function configFor(target: string, extra: Partial<HookVaultConfig> = {}): HookVaultConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    dbPath: ":memory:",
    sources: { app: { targetUrl: target, scheme: "none", maxAttempts: 5, backoffBaseMs: 20 } },
    ...extra,
  } as HookVaultConfig;
}

describe("Restart safety", () => {
  it("delivers pending and retrying events left by a previous process", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hookvault-"));
    const dest = await sink();
    const config = configFor(dest.url);
    const dbPath = join(dir, "events.db");

    const before = new EventStore(dbPath);
    before.createEvent({ source: "app", idempotencyKey: "never-tried", headers: {}, body: "one", maxAttempts: 5 });
    const { event } = before.createEvent({ source: "app", idempotencyKey: "failed-once", headers: {}, body: "two", maxAttempts: 5 });
    dest.reply.status = 500;
    const oldWorker = new DeliveryWorker(config, before);
    await oldWorker.deliverNow(event.id);
    await oldWorker.stop();
    assert.equal(before.getEvent(event.id)?.status, "retrying");
    before.close();

    dest.reply.status = 200;
    dest.bodies.length = 0;
    const store = new EventStore(dbPath);
    const worker = new DeliveryWorker(config, store);
    try {
      assert.equal(worker.resumePending(), 2);
      await until(() => store.listUndelivered().length === 0, "both deliveries");
      assert.deepEqual(dest.bodies.map(String).sort(), ["one", "two"]);
    } finally {
      await worker.stop();
      dest.server.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records an in-flight delivery before stop() resolves and schedules nothing afterwards", async () => {
    const dest = await sink();
    dest.reply.status = 500;
    dest.reply.delayMs = 100;
    const store = new EventStore(":memory:");
    const worker = new DeliveryWorker(configFor(dest.url), store);
    const { event } = store.createEvent({ source: "app", idempotencyKey: "k", headers: {}, body: "x", maxAttempts: 5 });
    try {
      worker.schedule(event.id);
      await until(() => dest.bodies.length === 1, "the request to arrive");
      await worker.stop();
      assert.equal(store.getEvent(event.id)?.attempts, 1);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(dest.bodies.length, 1);
    } finally {
      await worker.stop();
      dest.server.close();
      store.close();
    }
  });

  it("resumes through the real `hookvault start` command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hookvault-"));
    const dest = await sink();
    const dbPath = join(dir, "events.db");
    const configPath = join(dir, "hookvault.json");
    writeFileSync(configPath, JSON.stringify({ dbPath, sources: { app: { targetUrl: dest.url, scheme: "none" } } }));
    const store = new EventStore(dbPath);
    store.createEvent({ source: "app", idempotencyKey: "k", headers: {}, body: "left over", maxAttempts: 5 });
    store.close();

    const child = spawn(process.execPath, [CLI, "start", "--config", configPath, "--port", "0"]);
    let output = "";
    child.stdout.on("data", (c: Buffer) => (output += c));
    child.stderr.on("data", (c: Buffer) => (output += c));
    const exited = new Promise<number | null>((r) => child.on("exit", r));
    try {
      await until(() => dest.bodies.length === 1, `the delivery; output: ${output}`);
      assert.equal(String(dest.bodies[0]), "left over");
    } finally {
      child.kill("SIGTERM");
      assert.equal(await exited, 0);
      dest.server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Exact payload bytes", () => {
  it("verifies the signature of, stores and forwards a binary body unchanged", async () => {
    const dest = await sink();
    const secret = "s3cret";
    const config = configFor(dest.url);
    Object.assign(config.sources.app, { scheme: "github", secret });
    const store = new EventStore(":memory:");
    const worker = new DeliveryWorker(config, store);
    const server = createHookVaultServer(config, store, worker);
    const baseUrl = await listen(server);
    const body = Buffer.from([0x7b, 0xff, 0xfe, 0x00, 0x7d]);
    try {
      const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
      const res = await fetch(`${baseUrl}/ingest/app`, { method: "POST", headers: { "x-hub-signature-256": signature }, body });
      assert.equal(res.status, 202);
      await until(() => dest.bodies.length === 1, "delivery");
      assert.deepEqual(dest.bodies[0], body);
    } finally {
      await worker.stop();
      server.close();
      dest.server.close();
      store.close();
    }
  });

  it("opens a database created by 0.1.0", () => {
    const dir = mkdtempSync(join(tmpdir(), "hookvault-"));
    const dbPath = join(dir, "events.db");
    new EventStore(dbPath).close();
    const old = new DatabaseSync(dbPath);
    old.exec("ALTER TABLE events DROP COLUMN body_raw");
    old.close();
    const store = new EventStore(dbPath);
    const { event } = store.createEvent({ source: "app", idempotencyKey: "k", headers: {}, body: Buffer.from([0xff]), maxAttempts: 1 });
    assert.equal(store.getEvent(event.id)?.bodyBase64, "/w==");
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("Admin API protection", () => {
  function get(baseUrl: string, path: string, headers: Record<string, string> = {}, method = "GET"): Promise<number> {
    const { hostname, port } = new URL(baseUrl);
    return new Promise((resolve, reject) => {
      request({ hostname, port, path, method, headers }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }).on("error", reject).end();
    });
  }

  it("without a token rejects other websites, and answers 400 for malformed input", async () => {
    const config = configFor("http://127.0.0.1:1");
    const store = new EventStore(":memory:");
    const worker = new DeliveryWorker(config, store);
    const server = createHookVaultServer(config, store, worker);
    const baseUrl = await listen(server);
    try {
      assert.equal(await get(baseUrl, "/api/stats"), 200);
      assert.equal(await get(baseUrl, "/api/dlq/replay", { origin: baseUrl }, "POST"), 200);
      assert.equal(await get(baseUrl, "/api/dlq/replay", { origin: "https://evil.example" }, "POST"), 401);
      assert.equal(await get(baseUrl, "/api/events", { host: "evil.example" }), 401);
      assert.equal(await get(baseUrl, "//"), 400);
      assert.equal(await get(baseUrl, "/api/events?limit=1.5"), 400);
      assert.equal(await get(baseUrl, "/api/events?limit=2"), 200);
    } finally {
      await worker.stop();
      server.close();
      store.close();
    }
  });

  it("the dashboard can send the admin token", async () => {
    const config = configFor("http://127.0.0.1:1", { adminToken: "t0ken" });
    const store = new EventStore(":memory:");
    const worker = new DeliveryWorker(config, store);
    const server = createHookVaultServer(config, store, worker);
    const baseUrl = await listen(server);
    try {
      const html = await fetch(baseUrl).then((r) => r.text());
      assert.match(html, /id="tokenInput"/);
      assert.match(html, /authorization: 'Bearer '/);
      assert.equal(html.match(/await fetch\(/g)?.length, 1, "every call goes through api()");
      assert.equal(await get(baseUrl, "/api/stats"), 401);
      assert.equal(await get(baseUrl, "/api/stats", { authorization: "Bearer t0ken" }), 200);
    } finally {
      await worker.stop();
      server.close();
      store.close();
    }
  });

  it("refuses to listen beyond this machine without a token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hookvault-"));
    const configPath = join(dir, "hookvault.json");
    writeFileSync(configPath, JSON.stringify({ dbPath: join(dir, "e.db"), sources: { app: { targetUrl: "http://127.0.0.1:1", scheme: "none" } } }));
    const child = spawn(process.execPath, [CLI, "start", "--config", configPath, "--host", "0.0.0.0", "--port", "0"]);
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => (stderr += c));
    assert.equal(await new Promise((r) => child.on("close", r)), 1);
    assert.match(stderr, /adminToken/);
    rmSync(dir, { recursive: true, force: true });
  });
});
