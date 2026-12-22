import { createHmac, timingSafeEqual } from "node:crypto";
import type { SourceConfig, VerifyResult } from "./types.ts";

function safeEqualHex(expectedHex: string, actualHex: string): boolean {
  const expected = Buffer.from(expectedHex.toLowerCase(), "utf8");
  const actual = Buffer.from(actualHex.toLowerCase(), "utf8");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

function getHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

export function verifyHmacSignature(
  rawBody: string | Uint8Array,
  secret: string,
  headerValue: string | undefined,
  prefix = "",
): VerifyResult {
  if (!headerValue) {
    return { valid: false, reason: "Missing signature header" };
  }
  const actual = prefix && headerValue.startsWith(prefix)
    ? headerValue.slice(prefix.length)
    : headerValue;

  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  return safeEqualHex(expected, actual)
    ? { valid: true }
    : { valid: false, reason: "Invalid HMAC-SHA256 signature" };
}

export function verifyGithubSignature(
  rawBody: string | Uint8Array,
  secret: string,
  signatureHeader: string | undefined,
): VerifyResult {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return { valid: false, reason: "Missing or malformed X-Hub-Signature-256 header" };
  }
  return verifyHmacSignature(rawBody, secret, signatureHeader, "sha256=");
}

export function verifyStripeSignature(
  rawBody: string | Uint8Array,
  secret: string,
  signatureHeader: string | undefined,
  toleranceSeconds = 300,
  nowMs: number = Date.now(),
): VerifyResult {
  if (!signatureHeader) {
    return { valid: false, reason: "Missing Stripe-Signature header" };
  }

  let timestamp: string | undefined;
  const signatures: string[] = [];

  for (const part of signatureHeader.split(",")) {
    const [key, val] = part.trim().split("=", 2);
    if (key === "t" && val) timestamp = val;
    if (key === "v1" && val) signatures.push(val);
  }

  if (!timestamp || signatures.length === 0) {
    return { valid: false, reason: "Malformed Stripe-Signature header" };
  }

  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum)) {
    return { valid: false, reason: "Invalid Stripe signature timestamp" };
  }

  const ageSeconds = Math.abs(nowMs / 1000 - tsNum);
  if (ageSeconds > toleranceSeconds) {
    return {
      valid: false,
      reason: `Stripe signature timestamp outside tolerance (${Math.round(ageSeconds)}s > ${toleranceSeconds}s)`,
    };
  }

  const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex");
  const matched = signatures.some((sig) => safeEqualHex(expected, sig));

  return matched
    ? { valid: true }
    : { valid: false, reason: "Invalid Stripe v1 signature" };
}

export function verifySourceRequest(
  source: SourceConfig,
  rawBody: string | Uint8Array,
  headers: Record<string, string | string[] | undefined>,
  nowMs: number = Date.now(),
): VerifyResult {
  if (source.scheme === "none") {
    return { valid: true };
  }
  if (!source.secret) {
    return { valid: false, reason: `Source uses "${source.scheme}" verification but has no secret configured` };
  }

  if (source.scheme === "github") {
    const header = getHeader(headers, source.signatureHeader ?? "x-hub-signature-256");
    return verifyGithubSignature(rawBody, source.secret, header);
  }
  if (source.scheme === "stripe") {
    const header = getHeader(headers, source.signatureHeader ?? "stripe-signature");
    return verifyStripeSignature(rawBody, source.secret, header, source.toleranceSeconds ?? 300, nowMs);
  }
  const header = getHeader(headers, source.signatureHeader ?? "x-webhook-signature");
  return verifyHmacSignature(rawBody, source.secret, header);
}
