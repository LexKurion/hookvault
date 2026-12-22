import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { validateHookVaultConfig } from "../src/config.ts";
import { renderDashboardHtml } from "../src/dashboard.ts";
import { createHookVaultServer } from "../src/server.ts";
import { EventStore } from "../src/store.ts";
import type { HookVaultConfig } from "../src/types.ts";
import { DeliveryWorker } from "../src/worker.ts";

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("HookVault hardening", () => {
  it("validates config and rejects unknown keys, bad URLs, and missing secrets", () => {
    assert.throws(() => validateHookVaultConfig({ extra: true, sources: {} }), /Unknown top-level key/);
    assert.throws(
      () =>
        validateHookVaultConfig({
          sources: { bad: { targetUrl: "ftp://example.com", scheme: "none" } },
        }),
      /http: or https:/,
    );
    assert.throws(
      () =>
        validateHookVaultConfig({
          sources: { stripe: { targetUrl: "https://example.com", scheme: "stripe" } },
        }),
      /secret must be a non-empty string/,
    );
    const ok = validateHookVaultConfig({
      sources: { hook: { targetUrl: "http://127.0.0.1:9999/h", scheme: "none", maxAttempts: 2 } },
    });
    assert.ok(ok.sources.hook);
  });

  it("renders XSS-safe dashboard without innerHTML or inline onclick handlers", () => {
    const html = renderDashboardHtml();
    assert.ok(!html.includes(".innerHTML"));
    assert.ok(!html.includes("onclick="));
    assert.ok(html.includes("textContent"));
    assert.ok(html.includes("addEventListener"));
  });

  it("sets owner-only 0600 permissions on newly created SQLite DB files", () => {
    const dir = mkdtempSync(join(tmpdir(), "hookvault-perm-"));
    const dbPath = join(dir, "hv.db");
    const store = new EventStore(dbPath);
    try {
      const mode = statSync(dbPath).mode & 0o777;
      assert.equal(mode, 0o600);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles prototype keys, malformed URI, invalid status, 413 oversized body, and header redaction", async () => {
    const config: HookVaultConfig = {
      adminToken: "tok_super_secret",
      sources: {
        open: { targetUrl: "http://127.0.0.1:1/unreachable", scheme: "none", maxAttempts: 1, timeoutMs: 200 },
      },
    };
    const store = new EventStore(":memory:");
    const worker = new DeliveryWorker(config, store);
    const server = createHookVaultServer(config, store, worker);
    const baseUrl = await listen(server);

    try {
      // Prototype lookup blocked
      const protoRes = await fetch(`${baseUrl}/ingest/constructor`, { method: "POST", body: "{}" });
      assert.equal(protoRes.status, 404);

      // Malformed percent encoding -> 400
      const badUri = await fetch(`${baseUrl}/ingest/%E0%A4%A`, { method: "POST", body: "{}" });
      assert.equal(badUri.status, 400);

      // Oversized body (> 2MB) -> 413
      const huge = "x".repeat(2 * 1024 * 1024 + 10);
      const hugeRes = await fetch(`${baseUrl}/ingest/open`, { method: "POST", body: huge });
      assert.equal(hugeRes.status, 413);

      // Invalid status filter -> 400
      const badStatus = await fetch(`${baseUrl}/api/events?status=bogus`, {
        headers: { authorization: "Bearer tok_super_secret" },
      });
      assert.equal(badStatus.status, 400);

      // Wrong admin token -> 401
      const wrongAuth = await fetch(`${baseUrl}/api/stats`, {
        headers: { authorization: "Bearer wrong" },
      });
      assert.equal(wrongAuth.status, 401);

      // Sensitive headers redacted before storing
      const okRes = await fetch(`${baseUrl}/ingest/open`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer client-secret",
          cookie: "session=abc123",
        },
        body: '{"ok":true}',
      });
      assert.equal(okRes.status, 202);
      const { eventId } = (await okRes.json()) as { eventId: string };
      const stored = store.getEvent(eventId);
      assert.equal(stored?.headers.authorization, "[REDACTED]");
      assert.equal(stored?.headers.cookie, "[REDACTED]");
    } finally {
      worker.stop();
      await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
      store.close();
    }
  });

  it("supports --config=file CLI syntax and rejects invalid config", () => {
    const dir = mkdtempSync(join(tmpdir(), "hookvault-cli-"));
    const badPath = join(dir, "bad.json");
    writeFileSync(badPath, JSON.stringify({ nope: 1, sources: {} }), "utf8");
    try {
      const res = spawnSync(
        process.execPath,
        [resolve("bin/hookvault.ts"), "start", `--config=${badPath}`],
        { encoding: "utf8" },
      );
      assert.equal(res.status, 1);
      assert.ok(res.stderr.includes("Unknown top-level key"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
