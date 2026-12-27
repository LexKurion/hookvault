import type { HookVaultConfig, SignatureScheme, SourceConfig } from "./types.ts";

const ALLOWED_TOP_KEYS = new Set(["port", "host", "dbPath", "adminToken", "sources"]);
const ALLOWED_SOURCE_KEYS = new Set([
  "targetUrl",
  "scheme",
  "secret",
  "signatureHeader",
  "idempotencyHeader",
  "toleranceSeconds",
  "maxAttempts",
  "backoffBaseMs",
  "timeoutMs",
  "forwardHeaders",
]);
/** Stored as "[REDACTED]", so their real value can never be forwarded. */
export const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
]);
const ALLOWED_SCHEMES: readonly SignatureScheme[] = ["none", "github", "stripe", "hmac-sha256"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function validateHookVaultConfig(input: unknown): HookVaultConfig {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    throw new Error("Invalid HookVault config: root must be a JSON object");
  }

  for (const key of Object.keys(input)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      errors.push(`Unknown top-level key "${key}"`);
    }
  }

  if (input.port !== undefined) {
    if (!isPositiveInteger(input.port) || input.port > 65_535) {
      errors.push('Field "port" must be an integer between 1 and 65535');
    }
  }
  if (input.host !== undefined && (typeof input.host !== "string" || input.host.trim().length === 0)) {
    errors.push('Field "host" must be a non-empty string');
  }
  if (input.dbPath !== undefined && (typeof input.dbPath !== "string" || input.dbPath.trim().length === 0)) {
    errors.push('Field "dbPath" must be a non-empty string');
  }
  if (
    input.adminToken !== undefined &&
    (typeof input.adminToken !== "string" || input.adminToken.trim().length === 0)
  ) {
    errors.push('Field "adminToken" must be a non-empty string');
  }

  if (!isPlainObject(input.sources)) {
    errors.push('Field "sources" must be an object mapping source names to configs');
  } else {
    for (const [name, rawSource] of Object.entries(input.sources)) {
      if (!isPlainObject(rawSource)) {
        errors.push(`sources.${name} must be an object`);
        continue;
      }
      for (const sKey of Object.keys(rawSource)) {
        if (!ALLOWED_SOURCE_KEYS.has(sKey)) {
          errors.push(`Unknown key "sources.${name}.${sKey}"`);
        }
      }

      if (typeof rawSource.targetUrl !== "string" || rawSource.targetUrl.trim().length === 0) {
        errors.push(`sources.${name}.targetUrl must be a non-empty http(s) URL`);
      } else {
        try {
          const parsed = new URL(rawSource.targetUrl);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            errors.push(`sources.${name}.targetUrl must use http: or https: protocol`);
          }
        } catch {
          errors.push(`sources.${name}.targetUrl "${rawSource.targetUrl}" is not a valid URL`);
        }
      }

      const scheme = rawSource.scheme;
      if (!ALLOWED_SCHEMES.includes(scheme as SignatureScheme)) {
        errors.push(`sources.${name}.scheme must be one of: ${ALLOWED_SCHEMES.join(", ")}`);
      } else if (scheme !== "none") {
        if (typeof rawSource.secret !== "string" || rawSource.secret.trim().length === 0) {
          errors.push(`sources.${name}.secret must be a non-empty string when scheme is "${scheme}"`);
        }
      }

      for (const numField of ["toleranceSeconds", "maxAttempts", "backoffBaseMs", "timeoutMs"] as const) {
        if (rawSource[numField] !== undefined && !isPositiveInteger(rawSource[numField])) {
          errors.push(`sources.${name}.${numField} must be a positive integer`);
        }
      }

      if (rawSource.forwardHeaders !== undefined) {
        if (
          !Array.isArray(rawSource.forwardHeaders) ||
          !rawSource.forwardHeaders.every((h) => typeof h === "string")
        ) {
          errors.push(`sources.${name}.forwardHeaders must be an array of strings`);
        } else {
          for (const header of rawSource.forwardHeaders) {
            if (SENSITIVE_HEADERS.has(header.toLowerCase())) {
              errors.push(`sources.${name}.forwardHeaders cannot include "${header}": HookVault redacts it and does not keep its value`);
            }
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid HookVault config:\n  - ${errors.join("\n  - ")}`);
  }

  return input as unknown as HookVaultConfig & { sources: Record<string, SourceConfig> };
}
