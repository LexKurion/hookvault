export type EventStatus = "pending" | "retrying" | "delivered" | "dead_letter";

export type SignatureScheme = "none" | "github" | "stripe" | "hmac-sha256";

export interface SourceConfig {
  targetUrl: string;
  scheme: SignatureScheme;
  secret?: string;
  signatureHeader?: string;
  idempotencyHeader?: string;
  toleranceSeconds?: number;
  maxAttempts?: number;
  backoffBaseMs?: number;
  timeoutMs?: number;
  forwardHeaders?: string[];
}

export interface HookVaultConfig {
  port?: number;
  host?: string;
  dbPath?: string;
  adminToken?: string;
  sources: Record<string, SourceConfig>;
}

export interface WebhookEvent {
  id: string;
  source: string;
  idempotencyKey: string | null;
  status: EventStatus;
  headers: Record<string, string>;
  body: string;
  /** Exact original bytes, set only when the body is not valid UTF-8 text. */
  bodyBase64?: string;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: number | null;
  lastStatusCode: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface DeliveryAttempt {
  id: number;
  eventId: string;
  attemptNumber: number;
  statusCode: number | null;
  responseBody: string | null;
  error: string | null;
  durationMs: number;
  createdAt: number;
}

export interface EventStats {
  total: number;
  pending: number;
  retrying: number;
  delivered: number;
  deadLetter: number;
}

export interface VerifyResult {
  valid: boolean;
  reason?: string;
}

export interface HandlerTestOptions {
  url: string;
  scheme: Exclude<SignatureScheme, "none">;
  secret: string;
  /** Header that carries the signature, when it is not the scheme's usual one. */
  signatureHeader?: string;
  /** Body to send instead of the harmless sample. */
  body?: string;
  /** Value of X-GitHub-Event (github scheme only). */
  event?: string;
  timeoutMs?: number;
  /** How long to keep trying while the handler is still starting. */
  waitMs?: number;
}

export interface HandlerTestResult {
  name: string;
  expect: "accept" | "reject";
  status?: number;
  passed: boolean;
  problem?: string;
}

export interface HandlerTestReport {
  url: string;
  scheme: HandlerTestOptions["scheme"];
  passed: boolean;
  results: HandlerTestResult[];
}
