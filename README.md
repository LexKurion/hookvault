# @lexkurion/hookvault

Self-hosted single-runtime **webhook gateway, signature verifier, SQLite durable queue, dead-letter queue (DLQ) & 1-click replay dashboard** — built as a zero-dependency alternative to Hookdeck and Svix.

## Why It Exists

SaaS webhook routers charge steep per-event fees just to verify signatures, absorb traffic spikes during deploys, retry 500s, and replay failed webhooks. `hookvault` runs on a single Node.js process with built-in `node:sqlite` durability.

## Features

- **Signature Verification:** Built-in timing-safe verification for **Stripe** (`t=...,v1=...` + replay tolerance), **GitHub** (`X-Hub-Signature-256`), and generic **HMAC-SHA256**.
- **Idempotency Deduplication:** Unique SQLite constraint prevents double-processing retried provider deliveries.
- **Async Durable Queue & Backoff:** Responds `202 Accepted` immediately, delivers asynchronously with exponential backoff, and promotes exhausted events to the Dead-Letter Queue.
- **Built-In Replay Dashboard:** Clean dark-mode web UI at `GET /` for inspecting payloads, attempt histories, filtering statuses, and triggering 1-click replays.
- **Zero Dependencies & Docker Ready:** Uses Node 22.18+/26+ native TypeScript and `node:sqlite`.

## Quickstart

```bash
# 1. Generate starter config
node ./bin/hookvault.ts init --out hookvault.json

# 2. Start the gateway + dashboard
node ./bin/hookvault.ts start --config hookvault.json --port 8787 --db ./hookvault.db

# 3. Replay a failed event via CLI
node ./bin/hookvault.ts replay <eventId> --url http://127.0.0.1:8787
```

## HTTP Endpoints

- `POST /ingest/:source` — Verifies signature, persists event, returns `202` (or `200` on duplicate idempotency key)
- `GET /` — Built-in web replay dashboard
- `GET /health` — Health check & queue stats
- `GET /api/stats` — Queue counters
- `GET /api/events?status=&source=&limit=` — List stored events
- `GET /api/events/:id` — Event details & attempt history
- `POST /api/events/:id/replay` — Replay a single event
- `POST /api/dlq/replay` — Replay all `dead_letter` events

## Docker

```bash
docker build -t lexkurion/hookvault .
docker run -p 8787:8787 -v $(pwd)/data:/data lexkurion/hookvault
```

## Testing

```bash
node --test
```

## Sponsor LexKurion

If `hookvault` saves your team webhook SaaS bills or prevented dropped events, consider sponsoring at [github.com/sponsors/lexkurion](https://github.com/sponsors/lexkurion). Corporate tiers: `sponsors@lexkurion.com`.

## License

MIT © 2026 [LexKurion](https://lexkurion.com)
