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
