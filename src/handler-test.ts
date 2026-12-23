import { createHmac, randomUUID } from "node:crypto";
import type { HandlerTestOptions, HandlerTestReport, HandlerTestResult } from "./types.ts";

interface TestCase {
  name: string;
  expect: "accept" | "reject";
  /** What it means when the handler gets this one wrong. */
  problem: string;
  body: string;
  signature?: string;
}

const DEFAULT_HEADERS = {
  github: "x-hub-signature-256",
  stripe: "stripe-signature",
  "hmac-sha256": "x-webhook-signature",
} as const;

// Harmless on purpose: event types a real handler has nothing to do for.
function sampleBody(scheme: HandlerTestOptions["scheme"], nowMs: number): string {
  if (scheme === "github") return JSON.stringify({ zen: "HookVault handler test", hook_id: 1 });
  if (scheme === "stripe") {
    return JSON.stringify({
      id: `evt_hookvault_${randomUUID().replaceAll("-", "")}`,
      object: "event",
      type: "hookvault.test",
      created: Math.floor(nowMs / 1000),
      livemode: false,
      data: { object: {} },
    });
  }
  return JSON.stringify({ type: "hookvault.test", id: randomUUID() });
}

function sign(scheme: HandlerTestOptions["scheme"], secret: string, body: string, nowMs: number): string {
  if (scheme === "stripe") {
    const timestamp = Math.floor(nowMs / 1000);
    return `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
  }
  const hex = createHmac("sha256", secret).update(body).digest("hex");
  return scheme === "github" ? `sha256=${hex}` : hex;
}

function buildCases(options: HandlerTestOptions, nowMs: number): TestCase[] {
  const { scheme, secret } = options;
  const body = options.body ?? sampleBody(scheme, nowMs);
  // Still the same JSON, but no longer the same bytes once it is parsed and written again.
  const spaced = `\n  ${body}\n`;
  const valid = sign(scheme, secret, body, nowMs);

  const cases: TestCase[] = [
    {
      name: "valid signature",
      expect: "accept",
      problem: "A correctly signed webhook was refused. Check the secret, the header name and the scheme.",
      body,
      signature: valid,
    },
    {
      name: "valid signature, unusual spacing",
      expect: "accept",
      problem: "The signature must be checked against the raw request body, not against parsed and re-written JSON.",
      body: spaced,
      signature: sign(scheme, secret, spaced, nowMs),
    },
    {
      name: "missing signature",
      expect: "reject",
      problem: "Anyone can send this handler a webhook with no signature.",
      body,
    },
    {
      name: "malformed signature",
      expect: "reject",
      problem: "A signature that is not in the right format must be refused with a 4xx answer.",
      body,
      signature: "not-a-signature",
    },
    {
      name: "signed with another secret",
      expect: "reject",
      problem: "The handler does not check that the signature was made with your secret.",
      body,
      signature: sign(scheme, `${secret}-wrong`, body, nowMs),
    },
    {
      name: "body changed after signing",
      expect: "reject",
      problem: "The handler does not check that the signature matches the body.",
      body: spaced,
      signature: valid,
    },
  ];
  if (scheme === "stripe") {
    cases.push({
      name: "signature one hour old",
      expect: "reject",
      problem: "An old webhook can be captured and sent again. Refuse timestamps older than a few minutes.",
      body,
      signature: sign(scheme, secret, body, nowMs - 3_600_000),
    });
  }
  return cases;
}

async function send(options: HandlerTestOptions, testCase: TestCase): Promise<number> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "hookvault-test",
  };
  if (options.scheme === "github") {
    headers["x-github-event"] = options.event ?? "ping";
    headers["x-github-delivery"] = randomUUID();
  }
  if (testCase.signature !== undefined) {
    headers[options.signatureHeader ?? DEFAULT_HEADERS[options.scheme]] = testCase.signature;
  }
  const res = await fetch(options.url, {
    method: "POST",
    headers,
    body: testCase.body,
    redirect: "manual",
    signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
  });
  await res.body?.cancel();
  return res.status;
}

function describeFailure(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError") return "no answer in time";
    const code = (err.cause as { code?: string } | undefined)?.code;
    return code ?? err.message;
  }
  return String(err);
}

async function waitUntilReachable(url: string, waitMs: number): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const res = await fetch(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(5000) });
      await res.body?.cancel();
      return;
    } catch (err) {
      if (Date.now() >= deadline) throw new Error(`Could not reach ${url}: ${describeFailure(err)}`);
      await new Promise((done) => setTimeout(done, 250));
    }
  }
}

/** Sends signed and badly signed webhooks to a handler and checks which ones it accepts. */
export async function testWebhookHandler(options: HandlerTestOptions): Promise<HandlerTestReport> {
  if (!options.secret) throw new Error("A webhook secret is needed to sign the test webhooks");
  await waitUntilReachable(options.url, options.waitMs ?? 0);

  const results: HandlerTestResult[] = [];
  for (const testCase of buildCases(options, Date.now())) {
    const { name, expect, problem } = testCase;
    try {
      const status = await send(options, testCase);
      const passed = expect === "accept" ? status >= 200 && status < 300 : status >= 400 && status < 500;
      const crashed = status >= 500 ? "The handler crashed instead of answering. " : "";
      results.push({ name, expect, status, passed, ...(passed ? {} : { problem: `${crashed}${crashed && expect === "reject" ? "Answer bad signatures with 400 or 401." : problem}` }) });
    } catch (err) {
      results.push({ name, expect, passed: false, problem: `Request failed: ${describeFailure(err)}` });
    }
  }
  return { url: options.url, scheme: options.scheme, passed: results.every((r) => r.passed), results };
}
