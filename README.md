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

## API

All `/v1` routes require `Authorization: Bearer <KEY>`, except the bootstrap
`POST /v1/keys`, which succeeds only while no key exists. Errors use
`{"error":{"code","message","request_id"}}`.

| Area       | Routes                                                                                          |
| ---------- | ----------------------------------------------------------------------------------------------- |
| Keys       | `POST/GET /v1/keys`, `POST /v1/keys/:id/revoke`, `POST /v1/keys/:id/rotate`                     |
| Events     | `POST/GET /v1/events`, `GET /v1/events/:id`                                                     |
| Endpoints  | `POST/GET /v1/endpoints`, `GET/PATCH/DELETE /v1/endpoints/:id`, `POST .../rotate-secret`        |
| Deliveries | `GET /v1/deliveries`, `GET /v1/deliveries/:id`, `.../attempts`, `.../replay`, `.../cancel`      |
| Audit      | `GET /v1/audit`                                                                                 |
| Operations | `GET /healthz`, `/readyz`, `/healthz/workers`, `/metrics`                                       |

List routes accept `limit` (max 200) and cursor pagination; events and
deliveries support filters such as `event_type`, `status`, and `endpoint_id`.
See `api/openapi.yaml` for the full contract.

Minimal flow:

```bash
KEY=$(curl -s -X POST localhost:8080/v1/keys \
  -H 'Content-Type: application/json' -d '{"name":"demo"}' \
  | node -pe 'JSON.parse(require("fs").readFileSync(0)).key.key')

curl -X POST localhost:8080/v1/endpoints \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"name":"orders","url":"http://127.0.0.1:8080/demo/orders","event_types":["order.created"]}'

curl -X POST localhost:8080/v1/events \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: order-1' \
  -d '{"event_type":"order.created","data":{"order_id":"ord_789"}}'
```

## Configuration

Copy [`.env.example`](./.env.example) to `.env` and adjust it. Production
requires all of:

- `SIGNALMESH_ENV=production`
- `SIGNALMESH_DATA_FILE` — absolute path on a persistent volume
- `SIGNALMESH_SECRET_ENCRYPTION_KEY` — 32-byte hex for AES-256-GCM
- `SIGNALMESH_API_KEY_PEPPER` — 32-byte hex for API-key hashing

The process refuses to start if any are missing or invalid.

Other groups of settings:

| Group        | Variables                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------- |
| Delivery     | `SIGNALMESH_DELIVERY_TIMEOUT_MS`, `SIGNALMESH_MAX_ATTEMPTS`, retry base/max delay, lease    |
| Worker       | `SIGNALMESH_WORKER_CONCURRENCY`, poll interval, health max age, shutdown timeout            |
| Limits       | request/event byte caps, tenant rate limits, per-endpoint timeout/attempt/event-type/concurrency/rate caps |
| Retention    | event, delivery, and audit retention days; sweep interval                                   |
| Security     | optional outbound port allowlist, dashboard/demo enablement, internal tick token            |
| Logging      | `SIGNALMESH_LOG_LEVEL`                                                                      |

Retries and delivery caps are configurable per endpoint at runtime
(`max_attempts`, `base_delay_ms`, `max_delay_ms`, `max_concurrency`,
`rate_limit_per_minute`) via `PATCH /v1/endpoints/:id`.

### Rotation

- **Webhook signing secret:** `POST /v1/endpoints/:id/rotate-secret` keeps the
  previous secret valid during an overlap window.
- **Encryption key:** set `SIGNALMESH_SECRET_ENCRYPTION_KEY_PREVIOUS` while
  re-encrypting; see the runbook.
- **API key:** `POST /v1/keys/:id/rotate` revokes the old key and returns the
  new secret once.
- **API-key pepper:** changing it invalidates every stored key hash, so it has
  no in-place rotation path.

## Deployment

Run one long-lived process with Node.js 22+ and a persistent directory:

```bash
npm ci --omit=dev
SIGNALMESH_ENV=production \
SIGNALMESH_DATA_FILE=/var/lib/signalmesh/db.json \
SIGNALMESH_SECRET_ENCRYPTION_KEY=<32-byte-hex> \
SIGNALMESH_API_KEY_PEPPER=<32-byte-hex> \
  npm start
```

Use a process supervisor such as systemd. Only one process may own the data
file: do not run replicas, separate API/worker processes, or serverless
workers against it. For multiple hosts, put a shared queue/storage layer in
front of the service instead of sharing the file.

## Operations

| Need                    | Use                                                                 |
| ----------------------- | ------------------------------------------------------------------- |
| Liveness                | `GET /healthz`                                                      |
| Storage readiness       | `GET /readyz` — 503 when the data file cannot be written            |
| Delivery health         | `GET /healthz/workers` — 503 when no heartbeat is fresh             |
| Metrics                 | `GET /metrics` (Prometheus)                                         |
| Backup                  | `npm run backup -- /var/backups/signalmesh/db.json.<timestamp>`     |
| Restore                 | `npm run restore -- /var/backups/signalmesh/db.json.<timestamp>`    |
| Load probe (local only) | `npm run bench -- http://127.0.0.1:8080 500`                        |

Backups are verified as parseable JSON before writing or restoring. Restoring
older state can resend events, so receivers must stay idempotent. Alert on
`/healthz/workers`; do not remove instances from rotation on a worker-only
outage. Full procedures, alert suggestions, and retention behavior are in
[`docs/OPERATIONS.md`](./docs/OPERATIONS.md).

## Development

```bash
npm run check          # lint + format check + tests (the full gate)
npm test               # node:test suite
npm run test:coverage  # same, with experimental coverage
npm run lint:fix       # autofix lint issues
npm run format         # rewrite formatting
npm run smoke          # end-to-end flow against a running server
```

`npm run check` also fails when a public Express route and `api/openapi.yaml`
drift apart; demo and internal routes are intentionally excluded. Tests use an
explicit `"tests/*.test.js"` glob because Node 22/24 treats `--test` arguments
as paths rather than directories.

`tests/failure-injection.test.js` covers the durability edge cases directly:
failed `fsync`/`rename`, abandoned temp files, corrupt state, a worker
`SIGKILL`ed after claiming a delivery, and hostile response bodies.

## Limitations

- The JSON store coordinates a single host only; there is no replication.
- Rate limiting is per process; use a gateway for a hard multi-instance cap.
- `/dashboard` and `/demo/*` are unauthenticated demo surfaces, disabled by
  default in production. Enable only for local/demo use with
  `SIGNALMESH_ENABLE_DASHBOARD=true`.
- The engine verifies signatures but does not reject stale timestamps; receivers
  must enforce a freshness window (the bundled demo receiver does).
- Audit write failures are logged and signalled with `X-Audit-Write-Failed: 1`,
  but are not queued for automatic retry.
- Backups are whole-file snapshots; there is no point-in-time recovery.
- No OpenTelemetry tracing yet.

## Next steps

1. Endpoint verification handshake before activation.
2. Durable audit retry queue with bounded backoff.
3. `docs/architecture.md` and `docs/security.md` for operators and reviewers.
4. Release automation: CHANGELOG, version tags, and a published artifact.
