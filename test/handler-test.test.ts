import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { testWebhookHandler } from "../src/handler-test.ts";
import { verifySourceRequest } from "../src/signatures.ts";
import type { HandlerTestOptions } from "../src/types.ts";

const secret = "test-secret";
type Scheme = HandlerTestOptions["scheme"];

async function failures(
  scheme: Scheme,
  handler: (body: string, headers: IncomingHttpHeaders) => number,
  extra: Partial<HandlerTestOptions> = {},
): Promise<string[]> {
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (c: string) => (body += c)).on("end", () => {
      res.writeHead(req.method === "HEAD" ? 405 : handler(body, req.headers)).end();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
    const report = await testWebhookHandler({ url, scheme, secret, ...extra });
    const failed = report.results.filter((r) => !r.passed).map((r) => r.name);
    assert.equal(report.passed, failed.length === 0);
    return failed;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const check = (scheme: Scheme, body: string, headers: IncomingHttpHeaders, toleranceSeconds = 300): number =>
  verifySourceRequest({ targetUrl: "http://x", scheme, secret, toleranceSeconds }, body, headers).valid ? 200 : 401;

describe("testWebhookHandler", () => {
  for (const scheme of ["stripe", "github", "hmac-sha256"] as const) {
    it(`passes a correct ${scheme} handler`, async () => {
      assert.deepEqual(await failures(scheme, (b, h) => check(scheme, b, h)), []);
    });
  }

  it("fails a handler that checks nothing", async () => {
    assert.deepEqual(await failures("stripe", () => 200), [
      "missing signature",
      "malformed signature",
      "signed with another secret",
      "body changed after signing",
      "signature one hour old",
    ]);
  });

  it("fails a handler that refuses everything", async () => {
    assert.deepEqual(await failures("github", () => 401), ["valid signature", "valid signature, unusual spacing"]);
  });

  it("finds a handler that verifies re-written JSON", async () => {
    const found = await failures("github", (b, h) => check("github", JSON.stringify(JSON.parse(b)), h));
    assert.deepEqual(found, ["valid signature, unusual spacing", "body changed after signing"]);
  });

  it("finds a Stripe handler that ignores the timestamp", async () => {
    assert.deepEqual(await failures("stripe", (b, h) => check("stripe", b, h, 1e9)), ["signature one hour old"]);
  });

  it("does not count a crash as a rejection", async () => {
    const found = await failures("github", (b, h) => (h["x-hub-signature-256"] ? check("github", b, h) : 500));
    assert.deepEqual(found, ["missing signature"]);
  });

  it("uses the given header, body and event", async () => {
    const seen = new Set<string>();
    const found = await failures("github", (b, h) => {
      seen.add(`${h["x-github-event"]} ${b.trim()}`);
      return check("github", b, { "x-hub-signature-256": h["x-custom"] as string | undefined });
    }, { signatureHeader: "X-Custom", body: '{"a":"é"}', event: "push" });
    assert.deepEqual(found, []);
    assert.deepEqual([...seen], ['push {"a":"é"}']);
  });

  it("says when the handler cannot be reached", async () => {
    await assert.rejects(
      testWebhookHandler({ url: "http://127.0.0.1:1/hook", scheme: "github", secret }),
      /Could not reach http:\/\/127\.0\.0\.1:1\/hook/,
    );
  });
});
