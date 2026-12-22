# @lexkurion/hookvault

Self-hosted single-runtime **webhook gateway, signature verifier, SQLite durable queue, dead-letter queue (DLQ) & 1-click replay dashboard** — built as a zero-dependency alternative to Hookdeck and Svix.

## Why It Exists

SaaS webhook routers charge steep per-event fees just to verify signatures, absorb traffic spikes during deploys, retry 500s, and replay failed webhooks. `hookvault` runs on a single Node.js process with built-in `node:sqlite` durability.

## Features

- **Signature Verification:** Built-in timing-safe verification for **Stripe** (`t=...,v1=...` + replay tolerance), **GitHub** (`X-Hub-Signature-256`), and generic **HMAC-SHA256**.
- **Idempotency Deduplication:** Unique SQLite constraint prevents double-processing retried provider deliveries.
- **Async Durable Queue & Backoff:** Responds `202 Accepted` once the event is saved, delivers asynchronously with exponential backoff, resumes undelivered events after a restart or crash, and promotes exhausted events to the Dead-Letter Queue.
- **Exact Payloads:** Signatures are checked against the raw bytes, and binary bodies are stored and forwarded unchanged.
- **Built-In Replay Dashboard:** Clean dark-mode web UI at `GET /` for inspecting payloads, attempt histories, filtering statuses, and triggering 1-click replays.
- **Zero Dependencies & Docker Ready:** Uses Node 22.18+/26+ native TypeScript and `node:sqlite`.

## Quickstart

Requires **Node.js >=22.18.0**.

### Via npm / npx

```bash
npm install @lexkurion/hookvault

# 1. Generate starter config
npx @lexkurion/hookvault init --out hookvault.json

# 2. Start the gateway + dashboard
npx @lexkurion/hookvault start --config hookvault.json --port 8787 --db ./hookvault.db

# 3. Replay a failed event via CLI
npx @lexkurion/hookvault replay <eventId> --url http://127.0.0.1:8787
```

### Programmatic Usage

```ts
import { EventStore, DeliveryWorker, createHookVaultServer } from "@lexkurion/hookvault";
```

### From source

```bash
node ./bin/hookvault.ts init --out hookvault.json
node ./bin/hookvault.ts start --config hookvault.json --port 8787 --db ./hookvault.db
node ./bin/hookvault.ts replay <eventId> --url http://127.0.0.1:8787
```

## Delivery Guarantee

Delivery is **at least once**. If the process dies while a delivery is in progress, that event is sent again on the next start. Use the `x-hookvault-event-id` header in your app to ignore repeats.

## Admin Token

The dashboard data and every `/api/*` route can read and replay your webhooks. Set a long random `adminToken` in `hookvault.json` (for example from `openssl rand -hex 32`):

```json
{ "adminToken": "…", "sources": { } }
```

- **With a token:** enter it in the dashboard, pass `--token` to `hookvault replay`, or send `Authorization: Bearer <token>`.
- **Without a token:** `/api/*` only answers requests from the same machine, and `hookvault start` refuses to listen on any other address.
- `GET /health` (which includes queue counts) and the empty dashboard page are always public. `POST /ingest/:source` is protected by each source's signature.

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

The container listens on all addresses, so `data/hookvault.json` must set an `adminToken`.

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

## Repository & License

- GitHub: [github.com/LexKurion/hookvault](https://github.com/LexKurion/hookvault)
- MIT © 2026 [LexKurion](https://lexkurion.com)
