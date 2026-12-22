import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import {
  verifyGithubSignature,
  verifyHmacSignature,
  verifyStripeSignature,
} from "../src/signatures.ts";

describe("webhook signatures", () => {
  const body = JSON.stringify({ event: "payment.succeeded", amount: 4900 });
  const secret = "whsec_test_secret_123";

  it("verifies valid and rejects invalid GitHub signatures", () => {
    const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    assert.equal(verifyGithubSignature(body, secret, sig).valid, true);
    assert.equal(verifyGithubSignature(body, secret, "sha256=deadbeef").valid, false);
    assert.equal(verifyGithubSignature(body, secret, undefined).valid, false);
  });

  it("verifies Stripe timestamp + v1 signature and enforces replay tolerance", () => {
    const nowMs = 1_700_000_000_000;
    const ts = Math.floor(nowMs / 1000);
    const v1 = createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
    const header = `t=${ts},v1=${v1}`;

    assert.equal(verifyStripeSignature(body, secret, header, 300, nowMs).valid, true);
    assert.equal(verifyStripeSignature(body, secret, header, 300, nowMs + 400_000).valid, false);
    assert.equal(verifyStripeSignature(body, secret, `t=${ts},v1=wrong`, 300, nowMs).valid, false);
  });

  it("verifies generic HMAC-SHA256 signatures", () => {
    const sig = createHmac("sha256", secret).update(body).digest("hex");
    assert.equal(verifyHmacSignature(body, secret, sig).valid, true);
    assert.equal(verifyHmacSignature(body, secret, "bad").valid, false);
  });
});
