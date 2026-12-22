import type { EventStore } from "./store.ts";
import type { HookVaultConfig, WebhookEvent } from "./types.ts";

export class DeliveryWorker {
  private readonly config: HookVaultConfig;
  private readonly store: EventStore;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private stopped = false;

  constructor(config: HookVaultConfig, store: EventStore) {
    this.config = config;
    this.store = store;
  }

  schedule(eventId: string, delayMs = 0): void {
    if (this.stopped) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      // A manual replay may have settled this event while the timer was waiting.
      const status = this.store.getEvent(eventId)?.status;
      if (status !== "pending" && status !== "retrying") return;
      const delivery = this.deliverNow(eventId)
        .catch((err: unknown) => console.error(`Delivery of ${eventId} failed:`, err))
        .finally(() => this.inFlight.delete(delivery));
      this.inFlight.add(delivery);
    }, delayMs);
    timer.unref?.();
    this.timers.add(timer);
  }

  /** Schedule everything a previous process left undelivered. Call once at startup. */
  resumePending(): number {
    const due = this.store.listUndelivered();
    const now = Date.now();
    for (const { id, nextAttemptAt } of due) {
      this.schedule(id, Math.max(0, (nextAttemptAt ?? now) - now));
    }
    return due.length;
  }

  /** Stop scheduling. Resolves once deliveries already in flight are recorded. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) {
      clearTimeout(t);
    }
    this.timers.clear();
    await Promise.all(this.inFlight);
  }

  async deliverNow(eventId: string, options?: { isManualReplay?: boolean }): Promise<WebhookEvent | undefined> {
    const event = this.store.getEvent(eventId);
    if (!event) return undefined;

    const source = this.config.sources[event.source];
    if (!source) {
      this.store.recordAttempt({
        eventId: event.id,
        attemptNumber: event.attempts + 1,
        statusCode: null,
        responseBody: null,
        error: `Unknown source "${event.source}"`,
        durationMs: 0,
        newStatus: "dead_letter",
        nextAttemptAt: null,
      });
      return this.store.getEvent(eventId);
    }

    const attemptNumber = event.attempts + 1;
    const timeoutMs = source.timeoutMs ?? 5000;
    const maxAttempts = source.maxAttempts ?? event.maxAttempts;
    const backoffBaseMs = source.backoffBaseMs ?? 1000;

    const forwardHeaders: Record<string, string> = {
      "content-type": event.headers["content-type"] ?? "application/json",
      "x-hookvault-event-id": event.id,
      "x-hookvault-source": event.source,
      "x-hookvault-attempt": String(attemptNumber),
    };
    for (const headerName of source.forwardHeaders ?? []) {
      const lower = headerName.toLowerCase();
      if (event.headers[lower]) {
        forwardHeaders[lower] = event.headers[lower];
      }
    }

    const startedAt = Date.now();
    let statusCode: number | null = null;
    let responseBody: string | null = null;
    let errorMessage: string | null = null;

    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(source.targetUrl, {
        method: "POST",
        headers: forwardHeaders,
        body: event.bodyBase64 ? Buffer.from(event.bodyBase64, "base64") : event.body,
        signal: controller.signal,
      });
      statusCode = res.status;
      responseBody = (await res.text()).slice(0, 1024);
      if (!res.ok) {
        errorMessage = `HTTP ${res.status}`;
      }
    } catch (err: unknown) {
      errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timeoutHandle);
    }

    const durationMs = Date.now() - startedAt;

    if (errorMessage === null) {
      this.store.recordAttempt({
        eventId: event.id,
        attemptNumber,
        statusCode,
        responseBody,
        error: null,
        durationMs,
        newStatus: "delivered",
        nextAttemptAt: null,
      });
      return this.store.getEvent(eventId);
    }

    const exhausted = options?.isManualReplay ? true : attemptNumber >= maxAttempts;
    if (exhausted) {
      this.store.recordAttempt({
        eventId: event.id,
        attemptNumber,
        statusCode,
        responseBody,
        error: errorMessage,
        durationMs,
        newStatus: "dead_letter",
        nextAttemptAt: null,
      });
      return this.store.getEvent(eventId);
    }

    const delayMs = backoffBaseMs * Math.pow(2, attemptNumber - 1);
    this.store.recordAttempt({
      eventId: event.id,
      attemptNumber,
      statusCode,
      responseBody,
      error: errorMessage,
      durationMs,
      newStatus: "retrying",
      nextAttemptAt: Date.now() + delayMs,
    });
    this.schedule(event.id, delayMs);
    return this.store.getEvent(eventId);
  }

  async replayEvent(eventId: string): Promise<WebhookEvent | undefined> {
    const reset = this.store.resetForReplay(eventId);
    if (!reset) return undefined;
    return this.deliverNow(eventId, { isManualReplay: true });
  }

  async replayDeadLetters(): Promise<WebhookEvent[]> {
    const dead = this.store.listEvents({ status: "dead_letter", limit: 200 });
    const results: WebhookEvent[] = [];
    for (const evt of dead) {
      const updated = await this.replayEvent(evt.id);
      if (updated) results.push(updated);
    }
    return results;
  }
}
