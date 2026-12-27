import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  DeliveryAttempt,
  EventStats,
  EventStatus,
  WebhookEvent,
} from "./types.ts";

interface EventRow {
  id: string;
  source: string;
  idempotency_key: string | null;
  status: EventStatus;
  headers_json: string;
  body: string;
  body_raw: Uint8Array | null;
  attempts: number;
  max_attempts: number;
  next_attempt_at: number | null;
  last_status_code: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

interface AttemptRow {
  id: number;
  event_id: string;
  attempt_number: number;
  status_code: number | null;
  response_body: string | null;
  error: string | null;
  duration_ms: number;
  created_at: number;
}

function mapEvent(row: EventRow): WebhookEvent {
  return {
    id: row.id,
    source: row.source,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    headers: JSON.parse(row.headers_json) as Record<string, string>,
    body: row.body,
    ...(row.body_raw ? { bodyBase64: Buffer.from(row.body_raw).toString("base64") } : {}),
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    nextAttemptAt: row.next_attempt_at,
    lastStatusCode: row.last_status_code,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAttempt(row: AttemptRow): DeliveryAttempt {
  return {
    id: row.id,
    eventId: row.event_id,
    attemptNumber: row.attempt_number,
    statusCode: row.status_code,
    responseBody: row.response_body,
    error: row.error,
    durationMs: row.duration_ms,
    createdAt: row.created_at,
  };
}

export class EventStore {
  private readonly db: DatabaseSync;

  constructor(dbPath = ":memory:") {
    const isNewFile = dbPath !== ":memory:" && !existsSync(dbPath);
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (isNewFile) {
      chmodSync(dbPath, 0o600);
    }
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        idempotency_key TEXT,
        status TEXT NOT NULL,
        headers_json TEXT NOT NULL,
        body TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        next_attempt_at INTEGER,
        last_status_code INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_events_source_idem
        ON events (source, idempotency_key)
        WHERE idempotency_key IS NOT NULL;

      CREATE TABLE IF NOT EXISTS delivery_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL,
        attempt_number INTEGER NOT NULL,
        status_code INTEGER,
        response_body TEXT,
        error TEXT,
        duration_ms INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
      );
    `);

    // Added in 0.1.1: databases created by 0.1.0 do not have this column yet.
    const columns = this.db.prepare("PRAGMA table_info(events)").all() as unknown as Array<{ name: string }>;
    if (!columns.some((c) => c.name === "body_raw")) {
      this.db.exec("ALTER TABLE events ADD COLUMN body_raw BLOB;");
    }
  }

  createEvent(params: {
    source: string;
    idempotencyKey?: string | null;
    headers: Record<string, string>;
    body: string | Uint8Array;
    maxAttempts: number;
  }): { event: WebhookEvent; duplicate: boolean } {
    if (params.idempotencyKey) {
      const existing = this.db
        .prepare("SELECT * FROM events WHERE source = ? AND idempotency_key = ?")
        .get(params.source, params.idempotencyKey) as unknown as EventRow | undefined;
      if (existing) {
        return { event: mapEvent(existing), duplicate: true };
      }
    }

    // Keep the exact bytes when decoding to text would change them.
    const bytes = Buffer.from(params.body as Uint8Array);
    const text = bytes.toString("utf8");
    const bodyRaw = Buffer.from(text, "utf8").equals(bytes) ? null : bytes;

    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO events (
          id, source, idempotency_key, status, headers_json, body, body_raw,
          attempts, max_attempts, next_attempt_at, created_at, updated_at
        ) VALUES (?, ?, ?, 'pending', ?, ?, ?, 0, ?, ?, ?, ?)
      `)
      .run(
        id,
        params.source,
        params.idempotencyKey ?? null,
        JSON.stringify(params.headers),
        text,
        bodyRaw,
        params.maxAttempts,
        now,
        now,
        now,
      );

    return { event: this.getEvent(id)!, duplicate: false };
  }

  recordAttempt(params: {
    eventId: string;
    attemptNumber: number;
    statusCode: number | null;
    responseBody: string | null;
    error: string | null;
    durationMs: number;
    newStatus: EventStatus;
    nextAttemptAt: number | null;
  }): void {
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO delivery_attempts (
          event_id, attempt_number, status_code, response_body, error, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        params.eventId,
        params.attemptNumber,
        params.statusCode,
        params.responseBody,
        params.error,
        params.durationMs,
        now,
      );

    this.db
      .prepare(`
        UPDATE events
        SET status = ?,
            attempts = ?,
            next_attempt_at = ?,
            last_status_code = ?,
            last_error = ?,
            updated_at = ?
        WHERE id = ?
      `)
      .run(
        params.newStatus,
        params.attemptNumber,
        params.nextAttemptAt,
        params.statusCode,
        params.error,
        now,
        params.eventId,
      );
  }

  resetForReplay(id: string): WebhookEvent | undefined {
    const existing = this.getEvent(id);
    if (!existing) return undefined;
    const now = Date.now();
    this.db
      .prepare(`
        UPDATE events
        SET status = 'pending',
            next_attempt_at = ?,
            updated_at = ?
        WHERE id = ?
      `)
      .run(now, now, id);
    return this.getEvent(id);
  }

  getEvent(id: string): WebhookEvent | undefined {
    const row = this.db
      .prepare("SELECT * FROM events WHERE id = ?")
      .get(id) as unknown as EventRow | undefined;
    return row ? mapEvent(row) : undefined;
  }

  getAttempts(eventId: string): DeliveryAttempt[] {
    const rows = this.db
      .prepare("SELECT * FROM delivery_attempts WHERE event_id = ? ORDER BY attempt_number ASC, id ASC")
      .all(eventId) as unknown as AttemptRow[];
    return rows.map(mapAttempt);
  }

  listEvents(filter?: { status?: EventStatus; source?: string; limit?: number }): WebhookEvent[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.source) {
      clauses.push("source = ?");
      params.push(filter.source);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(Math.trunc(filter?.limit ?? 100), 1), 500);
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM events ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as unknown as EventRow[];
    return rows.map(mapEvent);
  }

  /** Every event that still has a delivery attempt due, oldest first. */
  listUndelivered(): Array<{ id: string; nextAttemptAt: number | null }> {
    return this.db
      .prepare(`
        SELECT id, next_attempt_at AS nextAttemptAt FROM events
        WHERE status IN ('pending', 'retrying')
        ORDER BY created_at ASC
      `)
      .all() as unknown as Array<{ id: string; nextAttemptAt: number | null }>;
  }

  /** Newest first, with no limit. */
  listDeadLetterIds(): string[] {
    const rows = this.db
      .prepare("SELECT id FROM events WHERE status = 'dead_letter' ORDER BY created_at DESC")
      .all() as unknown as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  getStats(): EventStats {
    const rows = this.db
      .prepare("SELECT status, COUNT(*) as cnt FROM events GROUP BY status")
      .all() as unknown as Array<{ status: EventStatus; cnt: number }>;
    const stats: EventStats = {
      total: 0,
      pending: 0,
      retrying: 0,
      delivered: 0,
      deadLetter: 0,
    };
    for (const r of rows) {
      const count = Number(r.cnt);
      stats.total += count;
      if (r.status === "pending") stats.pending = count;
      else if (r.status === "retrying") stats.retrying = count;
      else if (r.status === "delivered") stats.delivered = count;
      else if (r.status === "dead_letter") stats.deadLetter = count;
    }
    return stats;
  }

  close(): void {
    this.db.close();
  }
}
