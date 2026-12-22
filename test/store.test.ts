import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { EventStore } from "../src/store.ts";

describe("EventStore", () => {
  let store: EventStore;

  afterEach(() => {
    store?.close();
  });

  it("deduplicates by idempotency key and tracks attempts & stats", () => {
    store = new EventStore(":memory:");

    const first = store.createEvent({
      source: "stripe",
      idempotencyKey: "evt_001",
      headers: { "content-type": "application/json" },
      body: '{"id":"evt_001"}',
      maxAttempts: 3,
    });
    const dup = store.createEvent({
      source: "stripe",
      idempotencyKey: "evt_001",
      headers: { "content-type": "application/json" },
      body: '{"id":"evt_001"}',
      maxAttempts: 3,
    });

    assert.equal(first.duplicate, false);
    assert.equal(dup.duplicate, true);
    assert.equal(first.event.id, dup.event.id);

    store.recordAttempt({
      eventId: first.event.id,
      attemptNumber: 1,
      statusCode: 500,
      responseBody: "boom",
      error: "HTTP 500",
      durationMs: 12,
      newStatus: "dead_letter",
      nextAttemptAt: null,
    });

    assert.equal(store.getStats().deadLetter, 1);
    assert.equal(store.getAttempts(first.event.id).length, 1);

    store.resetForReplay(first.event.id);
    assert.equal(store.getEvent(first.event.id)?.status, "pending");
  });
});
