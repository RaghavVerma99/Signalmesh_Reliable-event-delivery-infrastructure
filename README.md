# SignalMesh

Self-hosted webhook delivery for teams that need durable fan-out without
running Kafka, Redis, or a database. One Node.js process owns a single JSON
file: ingest events, sign and deliver them over HTTP, retry with backoff,
dead-letter, and replay.

| Document                                        | Contents                                              |
| ----------------------------------------------- | ----------------------------------------------------- |
| [`api/openapi.yaml`](./api/openapi.yaml)         | API contract: routes, schemas, status codes           |
| [`docs/OPERATIONS.md`](./docs/OPERATIONS.md)     | Health, metrics, backup/restore, rotation, retention   |
| [`docs/receiver-guide.md`](./docs/receiver-guide.md) | Signature verification and idempotency for receivers |
| [`SIGNALMESH_SPEC.md`](./SIGNALMESH_SPEC.md)     | Historical design notes; not the shipped architecture |

## Quick start

```bash
npm install
npm run demo:reset    # seed an API key and three local receivers
npm run demo:server   # API + worker on :8080, fast retries, dashboard on
npm run demo:run      # exercise success, retry, dead-letter, and replay
```

Open <http://127.0.0.1:8080/dashboard> and paste the key printed by
`demo:reset`. To use a different port, set `PORT=8091` and
`SIGNALMESH_BASE_URL=http://127.0.0.1:8091`.

For a normal run use `npm start`. It starts the API and worker together; there
is no separate worker process to deploy.

## How delivery works

```text
POST /v1/events
  └─ event + initial deliveries written and fsynced ──► 202 Accepted
                                                          │
                          worker claims due delivery under a lease
                                                          │
                              sign ──► HTTP POST ──► record attempt
                                                          │
                              succeeded | retry_scheduled | dead_lettered
```

- **Durable before acknowledgement.** A `202` is returned only after the event
  and its initial deliveries are on disk.
- **At-least-once.** A crash mid-attempt can repeat a delivery. Receivers must
  deduplicate on `x-signalmesh-event-id`.
- **Signed requests.** Every POST carries `x-signalmesh-timestamp` and
  `x-signalmesh-signature: v1=HMAC-SHA256(secret, "<timestamp>.<raw body>")`.
  Secrets are encrypted at rest with AES-256-GCM.
- **Bounded retries.** Network errors, timeouts, `408`, `425`, `429`, and `5xx`
  retry with exponential backoff and jitter until the delivery dead-letters.
- **Per-endpoint caps.** Each endpoint can limit in-flight deliveries
  (`max_concurrency`) and dispatch rate (`rate_limit_per_minute`); capped work
  stays queued and is claimed when capacity is available.
- **Replay and cancel.** Replay is allowed for `succeeded` or `dead_lettered`
  deliveries; replayed deliveries record `replay_of`. Cancel stops pending or
  retry-scheduled work and prevents further retries for in-flight attempts.
- **Tenant isolation and scopes.** Every key belongs to an organization and is
  limited to its granted scopes (`admin` implies all; write implies matching
  read).
- **Idempotent ingestion.** An optional `Idempotency-Key` deduplicates events
  and rejects reuse with a different payload.
