#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { validateHookVaultConfig } from "../src/config.ts";
import { testWebhookHandler } from "../src/handler-test.ts";
import { createHookVaultServer } from "../src/server.ts";
import { EventStore } from "../src/store.ts";
import type { HandlerTestReport, HookVaultConfig } from "../src/types.ts";
import { DeliveryWorker } from "../src/worker.ts";

const STARTER_CONFIG: HookVaultConfig = {
  port: 8787,
  host: "127.0.0.1",
  dbPath: "./hookvault.db",
  sources: {
    stripe: {
      targetUrl: "http://127.0.0.1:3000/webhooks/stripe",
      scheme: "stripe",
      secret: "whsec_replace_me",
      toleranceSeconds: 300,
      maxAttempts: 5,
      backoffBaseMs: 2000,
      timeoutMs: 5000,
    },
    github: {
      targetUrl: "http://127.0.0.1:3000/webhooks/github",
      scheme: "github",
      secret: "replace_me",
      maxAttempts: 4,
      backoffBaseMs: 1500,
      timeoutMs: 5000,
    },
  },
};

function printHelp(): void {
  console.log(`hookvault — Self-Hosted Webhook Gateway & Replay Queue (LexKurion)

Usage:
  hookvault init [--out hookvault.json]
  hookvault start [--config hookvault.json] [--port 8787] [--host 127.0.0.1] [--db ./hookvault.db]
  hookvault replay <eventId> [--url http://127.0.0.1:8787] [--token <adminToken>]
  hookvault test <handlerUrl> --scheme stripe|github|hmac-sha256 [--secret-env WEBHOOK_SECRET]
                 [--header <name>] [--body event.json] [--event ping] [--wait <seconds>]
                 [--format text|json|github]
  hookvault --help
`);
}

function getFlag(args: string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i += 1) {
    let value: string | undefined;
    if (args[i] === flag) value = args[i + 1];
    else if (args[i].startsWith(prefix)) value = args[i].slice(prefix.length);
    else continue;
    if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    return value;
  }
  return undefined;
}

function printTestReport(report: HandlerTestReport, format: string): void {
  if (format === "json") {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  for (const r of report.results) {
    const answer = r.status === undefined ? "no answer" : `answered ${r.status}`;
    console.log(`${r.passed ? "PASS" : "FAIL"}  ${r.name}: should ${r.expect}, ${answer}`);
    if (r.problem && format === "text") console.log(`      ${r.problem}`);
    if (r.problem && format === "github") {
      const text = r.problem.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
      console.log(`::error title=Webhook handler (${r.name.replaceAll(",", "")})::${text}`);
    }
  }
  const passed = report.results.filter((r) => r.passed).length;
  console.log(`${passed} of ${report.results.length} checks passed.`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    return;
  }

  const command = argv[0];

  if (command === "init") {
    const outPath = resolve(getFlag(argv, "--out") ?? "hookvault.json");
    if (existsSync(outPath) && !argv.includes("--force")) {
      console.error(`File already exists: ${outPath} (use --force to overwrite)`);
      process.exitCode = 1;
      return;
    }
    writeFileSync(outPath, `${JSON.stringify(STARTER_CONFIG, null, 2)}\n`, "utf8");
    console.log(`Created starter config at ${outPath}`);
    return;
  }

  if (command === "replay") {
    const eventId = argv[1];
    if (!eventId) {
      console.error("Usage: hookvault replay <eventId> [--url http://127.0.0.1:8787]");
      process.exitCode = 1;
      return;
    }
    const baseUrl = (getFlag(argv, "--url") ?? "http://127.0.0.1:8787").replace(/\/$/, "");
    const token = getFlag(argv, "--token");
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;

    const res = await fetch(`${baseUrl}/api/events/${encodeURIComponent(eventId)}/replay`, {
      method: "POST",
      headers,
    });
    const text = await res.text();
    console.log(text);
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (command === "test") {
    const url = argv[1];
    if (!url || !/^https?:\/\//.test(url)) throw new Error("Usage: hookvault test <http(s)://handler-url> --scheme stripe");
    const scheme = getFlag(argv, "--scheme");
    if (scheme !== "stripe" && scheme !== "github" && scheme !== "hmac-sha256") {
      throw new Error("--scheme must be stripe, github or hmac-sha256");
    }
    const format = getFlag(argv, "--format") ?? "text";
    if (!["text", "json", "github"].includes(format)) throw new Error("--format must be text, json or github");
    const wait = Number(getFlag(argv, "--wait") ?? 0);
    if (!Number.isFinite(wait) || wait < 0) throw new Error("--wait must be a number of seconds");
    // Read from the environment so the secret does not end up in shell history or process lists.
    const secretEnv = getFlag(argv, "--secret-env") ?? "WEBHOOK_SECRET";
    const secret = process.env[secretEnv];
    if (!secret) throw new Error(`Set the webhook secret in the ${secretEnv} environment variable`);
    const bodyPath = getFlag(argv, "--body");

    const report = await testWebhookHandler({
      url,
      scheme,
      secret,
      signatureHeader: getFlag(argv, "--header"),
      body: bodyPath ? readFileSync(resolve(bodyPath), "utf8") : undefined,
      event: getFlag(argv, "--event"),
      waitMs: wait * 1000,
    });
    printTestReport(report, format);
    process.exitCode = report.passed ? 0 : 1;
    return;
  }

  if (command === "start") {
    const configPath = resolve(getFlag(argv, "--config") ?? "hookvault.json");
    const rawConfig = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
    const config = validateHookVaultConfig(rawConfig);
    const port = Number(getFlag(argv, "--port") ?? config.port ?? 8787);
    const host = getFlag(argv, "--host") ?? config.host ?? "127.0.0.1";
    const dbPath = getFlag(argv, "--db") ?? config.dbPath ?? "./hookvault.db";

    if (!config.adminToken && !["127.0.0.1", "localhost", "::1"].includes(host)) {
      console.error(
        `Refusing to listen on ${host} without an "adminToken" in ${configPath}: ` +
          "anyone who can reach it could read and replay your webhooks.",
      );
      process.exitCode = 1;
      return;
    }

    const store = new EventStore(dbPath);
    const worker = new DeliveryWorker(config, store);
    const server = createHookVaultServer(config, store, worker);

    const shutdown = (): void => {
      const settled = worker.stop();
      server.close(() => {
        void settled.then(() => {
          store.close();
          process.exit(0);
        });
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);

    server.listen(port, host, () => {
      console.log(`HookVault listening on http://${host}:${port} (db: ${dbPath})`);
      const resumed = worker.resumePending();
      if (resumed > 0) console.log(`Resumed ${resumed} undelivered event(s)`);
    });
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
