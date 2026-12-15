'use strict';

const express = require('express');
const crypto = require('crypto');
const defaultStore = require('./store');
const defaultConfig = require('./config');
const defaultMetrics = require('./metrics');
const defaultWorker = require('./worker');
const { genId, stableStringify, hashToken, nowIso, newRequestId } = require('./util');
const { validateDeliveryUrl, verifyDeliverySignature, encryptSecret, decryptSecret } = require('./security');
const { createRateLimiter } = require('./ratelimit');
const { renderDashboard } = require('./dashboard');
const { normalizeScopes, hasScope, grantedScopes, isValidScope, ALL_SCOPES } = require('./scopes');
const { createLogger } = require('./logging');

const logger = createLogger({ base: { component: 'api' } });

// Replay creates a new delivery generation. Only terminal outcomes may be
// replayed: replaying a pending/retry_scheduled delivery would race its
// existing attempt, and replaying a cancelled one would undo an operator's
// explicit decision.
const REPLAYABLE_STATUSES = new Set(['succeeded', 'dead_lettered']);
const TERMINAL_DELIVERY_STATUSES = new Set(['succeeded', 'dead_lettered', 'cancelled']);

function asyncHandler(fn) {
  return function wrapped(req, res, next) {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function errorBody(code, message, requestId) {
  return { error: { code, message, request_id: requestId } };
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

function publicEndpoint(ep) {
  if (!ep) return null;
  return {
    id: ep.id,
    name: ep.name,
    url: ep.url,
    event_types: ep.eventTypes || ['*'],
    active: ep.active,
    timeout_seconds: ep.timeoutMs ? ep.timeoutMs / 1000 : 10,
    max_attempts: ep.maxAttempts || 3,
    base_delay_ms: ep.baseDelayMs == null ? 2000 : ep.baseDelayMs,
    max_delay_ms: ep.maxDelayMs == null ? 3600000 : ep.maxDelayMs,
    max_concurrency: ep.maxConcurrency == null ? 0 : ep.maxConcurrency,
    rate_limit_per_minute: ep.rateLimitPerMinute == null ? 0 : ep.rateLimitPerMinute,
    created_at: ep.createdAt,
    updated_at: ep.updatedAt,
    deleted_at: ep.deletedAt || null,
  };
}

function publicDelivery(d) {
  return {
    id: d.id,
    event_id: d.eventId,
    event_type: d.eventType,
    endpoint_id: d.endpointId,
    status: d.status,
    attempt_count: d.attemptCount || 0,
    next_attempt_at: d.nextAttemptAt || null,
    last_status_code: d.lastStatusCode || null,
    last_error: d.lastError || null,
    cancel_requested: !!d.cancelRequested,
    replay_of: d.replayOf || null,
    created_at: d.createdAt,
    updated_at: d.updatedAt,
  };
}

function createApp(deps) {
  const store = (deps && deps.store) || defaultStore;
  const config = (deps && deps.config) || defaultConfig;
  const metrics = (deps && deps.metrics) || defaultMetrics;
  const worker = (deps && deps.worker) || defaultWorker;

  const app = express();
  // Request IDs must exist before the body parser: malformed JSON throws in
  // express.json(), and the error handler needs an ID to return to the caller.
  app.use((req, res, next) => {
    req.id = newRequestId();
    next();
  });
  const maxEventBytes = Math.max(1024, parseInt(process.env.SIGNALMESH_MAX_EVENT_BYTES || '262144', 10) || 262144);
  app.use(
    express.json({
      limit: maxEventBytes,
      // Signatures are over the exact bytes sent by the worker, not a
      // re-serialized object (which may reorder keys or drop whitespace).
      verify: (req, res, buf) => {
        req.rawBody = buf.toString('utf8');
      },
    })
  );

  const limiter = createRateLimiter(config.rateLimit);

  function log(level, msg, fields) {
    logger[level](msg, fields);
  }

  /** Only heartbeats seen within the freshness window count as live workers. */
  function freshWorkerHeartbeats(heartbeats, maxAgeMs) {
    const cutoff = Date.now() - (maxAgeMs || 60000);
    return (heartbeats || [])
      .filter((w) => {
        const seen = Date.parse(w && w.last_seen_at);
        return Number.isFinite(seen) && seen >= cutoff;
      })
      .sort((a, b) => Date.parse(b.last_seen_at) - Date.parse(a.last_seen_at));
  }

  /**
   * Scope gate. Keys were stored with scopes from day one but nothing
   * enforced them, so a "read-only" key could still mutate a tenant.
   */
  function requireScope(scope) {
    return function scopeGuard(req, res, next) {
      // The bootstrap key is created before any key exists, so there is no
      // key to carry scopes yet.
      if (req.bootstrap) return next();
      if (hasScope(req.key, scope)) return next();
      log('warn', 'scope_denied', { request_id: req.id, organization_id: req.organizationId, key_id: req.key && req.key.id, required_scope: scope });
      return res.status(403).json(errorBody('forbidden', 'API key does not have the required scope: ' + scope, req.id));
    };
  }

  /**
   * The domain mutation has already committed by the time we write audit
   * records. An audit failure must not turn that success into a 500; surface
   * it in the response and logs instead so operators can reconcile later.
   */
  async function writeAudit(input, req, res) {
    try {
      await store.appendAudit(input);
      return true;
    } catch (err) {
      res.setHeader('X-Audit-Write-Failed', '1');
      log('error', 'audit_write_failed', {
        request_id: req.id,
        action: input.action,
        error: String(err && err.message ? err.message : err),
      });
      return false;
    }
  }

  function audit(req, res, action, resourceType, resourceId, metadata) {
    return writeAudit(
      {
        organizationId: req.organizationId,
        actorKeyId: req.key ? req.key.id : null,
        action,
        resourceType,
        resourceId,
        metadata: metadata || null,
      },
      req,
      res
    );
  }

  app.use((req, res, next) => {
    const startAt = Date.now();
    res.on('finish', () => {
      metrics.inc('http_requests_total');
      log('info', 'http_request', {
        request_id: req.id,
        organization_id: req.organizationId || null,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        duration_ms: Date.now() - startAt,
      });
    });
    next();
  });

  async function authenticate(req) {
    const header = req.headers.authorization || '';
    const parts = header.split(' ');
    const token = parts[0] === 'Bearer' ? parts[1] : null;
    if (!token) return { status: 401, code: 'unauthorized', message: 'Missing API key' };
    const key = await store.findKeyByToken(token);
    if (!key) return { status: 401, code: 'unauthorized', message: 'Invalid API key' };
    req.key = key;
    req.organizationId = key.organizationId;
    return null;
  }

  app.use(
    '/v1',
    asyncHandler(async (req, res, next) => {
      const isBootstrap = req.method === 'POST' && req.path === '/keys' && (await store.countKeys()) === 0;
      // Bootstrap is unauthenticated, so it gets its own per-IP bucket; it
      // must not be an unlimited way to hammer the key-creation route.
      let limitKey = 'bootstrap:' + (req.ip || 'unknown');
      if (!isBootstrap) {
        const authError = await authenticate(req);
        if (authError) {
          return res.status(authError.status).json(errorBody(authError.code, authError.message, req.id));
        }
        limitKey = req.organizationId;
      }
      if (config.rateLimit.enabled) {
        const verdict = limiter(limitKey);
        if (!verdict.allowed) {
          res.set('Retry-After', String(verdict.retryAfterSeconds));
          return res.status(429).json(errorBody('rate_limited', 'Tenant rate limit exceeded', req.id));
        }
      }
      if (isBootstrap) req.bootstrap = true;
      return next();
    })
  );

  app.get('/healthz', (req, res) => {
    res.json({ status: 'ok', service: 'signalmesh' });
  });

  /**
   * Readiness means "this process can accept and durably persist requests".
   *
   * It deliberately does NOT fail when workers are missing: events are
   * persisted first and delivered later, so pulling the API out of the load
   * balancer because the worker deployment is down would turn a partial
   * outage into a total one. Worker liveness is reported separately.
   */
  app.get(
    '/readyz',
    asyncHandler(async (req, res) => {
      try {
        await store.ping();
        const body = { status: 'ok', service: 'signalmesh', storage: store.kind };
        if (store.listWorkerHeartbeats) {
          const workers = freshWorkerHeartbeats(await store.listWorkerHeartbeats(), config.workerHealthMaxAgeMs);
          body.workers = workers.length;
          body.worker_last_seen_at = workers.length ? workers[0].last_seen_at : null;
        }
        res.json(body);
      } catch {
        res.status(503).json({ status: 'unavailable', service: 'signalmesh', storage: store.kind });
      }
    })
  );

  /**
   * Worker liveness. Alert on this, not on `/readyz`: a non-200 here means
   * deliveries are not being processed even though events are still accepted.
   */
  app.get(
    '/healthz/workers',
    asyncHandler(async (req, res) => {
      const heartbeats = store.listWorkerHeartbeats ? await store.listWorkerHeartbeats() : [];
      const workers = freshWorkerHeartbeats(heartbeats, config.workerHealthMaxAgeMs);
      const body = {
        status: workers.length ? 'ok' : 'unavailable',
        service: 'signalmesh',
        workers: workers.length,
        stale_workers: heartbeats.length - workers.length,
        worker_last_seen_at: workers.length ? workers[0].last_seen_at : null,
        max_age_seconds: Math.round((config.workerHealthMaxAgeMs || 60000) / 1000),
      };
      res.status(workers.length ? 200 : 503).json(body);
    })
  );

  app.get('/metrics', (req, res) => {
    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.status(200).send(metrics.renderPrometheus());
  });

  // ---- API keys --------------------------------------------------------
  app.post(
    '/v1/keys',
    requireScope('keys:write'),
    asyncHandler(async (req, res) => {
      const body = req.body || {};
      const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'default';
      let organizationId;
      const ownScopes = Array.isArray(req.key && req.key.scopes) ? req.key.scopes : [];
      const legacyAdmin = !!(req.key && !Array.isArray(req.key.scopes));
      // Bootstrap and legacy scope-less keys explicitly create admin keys.
      // Every other caller defaults to its own scopes when none are supplied.
      const requestedScopes = Array.isArray(body.scopes) ? body.scopes : req.bootstrap || legacyAdmin ? ['admin'] : ownScopes;
      const unknown = requestedScopes.filter((s) => typeof s !== 'string' || !isValidScope(s));
      if (unknown.length) {
        return res.status(422).json(errorBody('validation_failed', 'unknown scope(s): ' + unknown.join(', ') + '. Available: ' + ALL_SCOPES.join(', '), req.id));
      }
      // Scope delegation is monotonic: a non-admin caller cannot grant a
      // scope it does not itself hold (including `admin`).
      if (!req.bootstrap && !hasScope(req.key, 'admin')) {
        const grantable = grantedScopes(ownScopes);
        const denied = requestedScopes.filter((s) => !grantable.has(s));
        if (denied.length) {
          return res.status(403).json(errorBody('forbidden', 'Cannot grant scope(s) not held by the caller: ' + denied.join(', '), req.id));
        }
      }
      const scopes = normalizeScopes(requestedScopes);
      if (req.bootstrap) {
        const orgName = typeof body.organization === 'string' && body.organization.trim() ? body.organization.trim() : 'default';
        const boot = await store.bootstrapFirstKey({ name, organizationName: orgName, scopes });
        if (!boot.created) {
          return res.status(401).json(errorBody('unauthorized', 'Bootstrap already completed; authenticate with an existing API key', req.id));
        }
        organizationId = boot.organization.id;
        await writeAudit(
          {
            organizationId,
            actorKeyId: boot.key.id,
            action: 'api_key.created',
            resourceType: 'api_key',
            resourceId: boot.key.id,
            metadata: { name: boot.key.name, scopes, bootstrap: true },
          },
          req,
          res
        );
        log('info', 'api_key_created', { key_id: boot.key.id, organization_id: organizationId, name: boot.key.name, bootstrap: true });
        return res.status(201).json({
          key: boot.key,
          organization_id: organizationId,
          note: 'Store this key now. SignalMesh only stores its hash.',
        });
      }
      organizationId = req.organizationId;
      const created = await store.createKey({ name, organizationId, scopes });
      await writeAudit(
        {
          organizationId,
          actorKeyId: req.key ? req.key.id : created.id,
          action: 'api_key.created',
          resourceType: 'api_key',
          resourceId: created.id,
          metadata: { name: created.name, scopes },
        },
        req,
        res
      );
      log('info', 'api_key_created', { key_id: created.id, organization_id: organizationId, name: created.name });
      return res.status(201).json({
        key: created,
        organization_id: organizationId,
        note: 'Store this key now. SignalMesh only stores its hash.',
      });
    })
  );

  app.get(
    '/v1/keys',
    requireScope('keys:read'),
    asyncHandler(async (req, res) => {
      const keys = await store.listKeys(req.organizationId);
      return res.json({ data: keys, total: keys.length });
    })
  );

  app.post(
    '/v1/keys/:id/revoke',
    requireScope('keys:write'),
    asyncHandler(async (req, res) => {
      const key = await store.revokeKey(req.params.id, req.organizationId);
      if (!key) return res.status(404).json(errorBody('not_found', 'API key not found', req.id));
      await audit(req, res, 'api_key.revoked', 'api_key', key.id, { name: key.name });
      log('info', 'api_key_revoked', { key_id: key.id, organization_id: req.organizationId });
      return res.json({ revoked: true, id: key.id, revoked_at: key.revokedAt });
    })
  );

  app.post(
    '/v1/keys/:id/rotate',
    requireScope('keys:write'),
    asyncHandler(async (req, res) => {
      const rotated = await store.rotateKey(req.params.id, req.organizationId);
      if (!rotated) return res.status(404).json(errorBody('not_found', 'API key not found or already revoked', req.id));
      await audit(req, res, 'api_key.rotated', 'api_key', rotated.key.id, {
        name: rotated.key.name,
        rotated_from: rotated.revokedKeyId,
      });
      log('info', 'api_key_rotated', { key_id: rotated.key.id, rotated_from: rotated.revokedKeyId, organization_id: req.organizationId });
      return res.status(201).json({
        key: rotated.key,
        rotated_from: rotated.revokedKeyId,
        note: 'Store this key now. The previous key has been revoked.',
      });
    })
  );

  // ---- events ----------------------------------------------------------
  app.post(
    '/v1/events',
    requireScope('events:write'),
    asyncHandler(async (req, res) => {
      const body = req.body || {};
      const eventType = typeof body.event_type === 'string' ? body.event_type.trim() : '';
      if (!eventType) {
        metrics.inc('events_ingest_errors_total');
        return res.status(422).json(errorBody('validation_failed', 'event_type is required', req.id));
      }
      const data = body.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data : {};
      const occurredAt = typeof body.occurred_at === 'string' && body.occurred_at ? body.occurred_at : null;
      const metadata = body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata) ? body.metadata : {};
      const idempotencyKey = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';

      const fingerprint = hashToken(idempotencyKey + '|' + stableStringify({ event_type: eventType, data, occurred_at: occurredAt, metadata }));

      const event = {
        id: genId('evt'),
        organizationId: req.organizationId,
        eventType,
        data,
        occurredAt,
        metadata,
        createdAt: nowIso(),
        deliveries: [],
      };

      const endpoints = (await store.listEndpoints(req.organizationId)).filter((e) => e.active);
      const deliveries = [];
      for (const ep of endpoints) {
        const subscribed = !ep.eventTypes || ep.eventTypes.indexOf('*') !== -1 || ep.eventTypes.indexOf(eventType) !== -1;
        if (!subscribed) continue;
        deliveries.push({
          id: genId('dlv'),
          organizationId: req.organizationId,
          eventId: event.id,
          eventType,
          endpointId: ep.id,
          status: 'pending',
          attemptCount: 0,
          nextAttemptAt: nowIso(),
          lastStatusCode: null,
          lastError: null,
          createdAt: nowIso(),
          updatedAt: nowIso(),
          attempts: [],
        });
      }
      event.deliveries = deliveries.map((d) => d.id);

      const idempotency = idempotencyKey
        ? {
            organizationId: req.organizationId,
            operation: 'events',
            key: idempotencyKey,
            requestHash: fingerprint,
            responseStatus: 202,
            responseBody: { event_id: event.id, status: 'accepted', deliveries_created: deliveries.length },
            expiresAt: config.idempotencyTtlMs > 0 ? new Date(Date.now() + config.idempotencyTtlMs).toISOString() : null,
          }
        : null;

      let result;
      try {
        result = await store.ingestEvent({ event, deliveries, idempotency });
      } catch (err) {
        log('error', 'event_persist_failed', { event_id: event.id, error: String(err && err.message ? err.message : err) });
        metrics.inc('events_ingest_errors_total');
        return res.status(503).json(errorBody('storage_unavailable', 'Could not durably persist event', req.id));
      }

      if (result.status === 'conflict') {
        return res.status(409).json(errorBody('idempotency_conflict', 'idempotency key already used with a different payload', req.id));
      }
      if (result.status === 'duplicate') {
        return res.status(200).json(Object.assign({ idempotent: true }, result.responseBody));
      }

      metrics.inc('events_accepted_total');
      metrics.inc('deliveries_created_total', deliveries.length);
      await audit(req, res, 'event.accepted', 'event', event.id, { event_type: eventType, deliveries_created: deliveries.length });
      log('info', 'event_accepted', { event_id: event.id, organization_id: req.organizationId, event_type: eventType, deliveries_created: deliveries.length });
      return res.status(202).json({ event_id: event.id, status: 'accepted', created_at: event.createdAt, deliveries_created: deliveries.length });
    })
  );

  app.get(
    '/v1/events',
    requireScope('events:read'),
    asyncHandler(async (req, res) => {
      const limit = req.query.limit ? Math.min(parseInt(req.query.limit, 10) || 50, 200) : 50;
      const eventType = typeof req.query.event_type === 'string' ? req.query.event_type : null;
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
      const result = await store.listEvents({ organizationId: req.organizationId, eventType, limit, cursor });
      // One aggregate query for the whole page instead of one COUNT per event.
      const counts = await store.countDeliveriesForEvents(
        result.data.map((e) => e.id),
        req.organizationId
      );
      const data = result.data.map((e) => ({
        id: e.id,
        event_id: e.id,
        event_type: e.eventType,
        data: e.data,
        occurred_at: e.occurredAt,
        metadata: e.metadata,
        created_at: e.createdAt,
        deliveries: e.deliveries || [],
        delivery_count: counts.get(e.id) || 0,
      }));
      return res.json({ data, next_cursor: result.next_cursor, total: result.total });
    })
  );

  app.get(
    '/v1/events/:id',
    requireScope('events:read'),
    asyncHandler(async (req, res) => {
      const event = await store.getEvent(req.params.id, req.organizationId);
      if (!event) return res.status(404).json(errorBody('not_found', 'Event not found', req.id));
      const deliveries = await store.listDeliveries({ organizationId: req.organizationId, eventId: event.id, limit: 200 });
      return res.json({
        event: {
          id: event.id,
          event_id: event.id,
          event_type: event.eventType,
          data: event.data,
          occurred_at: event.occurredAt,
          metadata: event.metadata,
          created_at: event.createdAt,
          deliveries: (event.deliveries || []).slice(),
          delivery_count: deliveries.total,
        },
        deliveries: deliveries.data.map(publicDelivery),
      });
    })
  );

  // ---- endpoints -------------------------------------------------------
  app.post(
    '/v1/endpoints',
    requireScope('endpoints:write'),
    asyncHandler(async (req, res) => {
      const body = req.body || {};
      const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'endpoint';
      const url = typeof body.url === 'string' ? body.url.trim() : '';
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        return res.status(422).json(errorBody('validation_failed', 'url must be a valid http(s) URL', req.id));
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return res.status(422).json(errorBody('validation_failed', 'url must use http or https', req.id));
      }
      const check = await validateDeliveryUrl(url);
      if (!check.ok) {
        return res.status(422).json(errorBody('validation_failed', 'url rejected: ' + check.error, req.id));
      }
      const eventTypes = Array.isArray(body.event_types) ? body.event_types.filter((t) => typeof t === 'string') : ['*'];
      if (eventTypes.length > config.delivery.maxEventTypes) {
        return res.status(422).json(errorBody('validation_failed', 'too many event_types (max ' + config.delivery.maxEventTypes + ')', req.id));
      }
      const defaultTimeoutSeconds = Math.max(1, Math.floor((parseInt(process.env.SIGNALMESH_DELIVERY_TIMEOUT_MS || '10000', 10) || 10000) / 1000));
      const defaultMaxAttempts = Math.max(1, parseInt(process.env.SIGNALMESH_MAX_ATTEMPTS || '8', 10) || 8);
      const defaultBaseDelayMs = Math.max(0, parseInt(process.env.SIGNALMESH_RETRY_BASE_DELAY_MS || '2000', 10) || 2000);
      const defaultMaxDelayMs = Math.max(0, parseInt(process.env.SIGNALMESH_RETRY_MAX_DELAY_MS || '3600000', 10) || 3600000);
      const timeoutSeconds = typeof body.timeout_seconds === 'number' && body.timeout_seconds > 0 ? body.timeout_seconds : defaultTimeoutSeconds;
      const maxAttempts = typeof body.max_attempts === 'number' && body.max_attempts > 0 ? body.max_attempts : defaultMaxAttempts;
      if (timeoutSeconds * 1000 > config.delivery.maxTimeoutMs) {
        return res.status(422).json(errorBody('validation_failed', 'timeout_seconds exceeds the maximum of ' + Math.floor(config.delivery.maxTimeoutMs / 1000), req.id));
      }
      if (maxAttempts > config.delivery.maxAttempts) {
        return res.status(422).json(errorBody('validation_failed', 'max_attempts exceeds the maximum of ' + config.delivery.maxAttempts, req.id));
      }
      const maxConcurrency = body.max_concurrency === undefined ? config.delivery.defaultMaxConcurrency : body.max_concurrency;
      const rateLimitPerMinute = body.rate_limit_per_minute === undefined ? config.delivery.defaultRateLimitPerMinute : body.rate_limit_per_minute;
      if (typeof maxConcurrency !== 'number' || !Number.isInteger(maxConcurrency) || maxConcurrency < 0) {
        return res.status(422).json(errorBody('validation_failed', 'max_concurrency must be an integer >= 0 (0 = unlimited)', req.id));
      }
      if (typeof rateLimitPerMinute !== 'number' || !Number.isInteger(rateLimitPerMinute) || rateLimitPerMinute < 0) {
        return res.status(422).json(errorBody('validation_failed', 'rate_limit_per_minute must be an integer >= 0 (0 = unlimited)', req.id));
      }
      const signingSecret = 'whsec_' + crypto.randomBytes(4).toString('hex') + crypto.randomBytes(8).toString('hex');
      const endpoint = await store.insertEndpoint({
        id: genId('ep'),
        organizationId: req.organizationId,
        name,
        url,
        eventTypes,
        active: body.active === undefined ? true : !!body.active,
        signingSecret: encryptSecret(signingSecret),
        timeoutMs: timeoutSeconds * 1000,
        maxAttempts,
        baseDelayMs: defaultBaseDelayMs,
        maxDelayMs: defaultMaxDelayMs,
        maxConcurrency,
        rateLimitPerMinute,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        deletedAt: null,
      });
      await audit(req, res, 'endpoint.created', 'endpoint', endpoint.id, { name: endpoint.name, url: endpoint.url });
      return res.status(201).json({ endpoint: publicEndpoint(endpoint), signing_secret: signingSecret });
    })
  );

  app.get(
    '/v1/endpoints',
    requireScope('endpoints:read'),
    asyncHandler(async (req, res) => {
      const limit = req.query.limit ? Math.min(parseInt(req.query.limit, 10) || 50, 200) : 50;
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
      const result = await store.listEndpointsPage({ organizationId: req.organizationId, limit, cursor });
      return res.json({ data: result.data.map(publicEndpoint), next_cursor: result.next_cursor, total: result.total });
    })
  );

  app.get(
    '/v1/endpoints/:id',
    requireScope('endpoints:read'),
    asyncHandler(async (req, res) => {
      const ep = await store.getEndpoint(req.params.id, req.organizationId);
      if (!ep) return res.status(404).json(errorBody('not_found', 'Endpoint not found', req.id));
      return res.json({ endpoint: publicEndpoint(ep) });
    })
  );

  app.patch(
    '/v1/endpoints/:id',
    requireScope('endpoints:write'),
    asyncHandler(async (req, res) => {
      const existing = await store.getEndpoint(req.params.id, req.organizationId);
      if (!existing) return res.status(404).json(errorBody('not_found', 'Endpoint not found', req.id));
      const body = req.body || {};
      const patch = {};
      if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim();
      if (Array.isArray(body.event_types)) {
        if (body.event_types.filter((t) => typeof t === 'string').length > config.delivery.maxEventTypes) {
          return res.status(422).json(errorBody('validation_failed', 'too many event_types (max ' + config.delivery.maxEventTypes + ')', req.id));
        }
        patch.eventTypes = body.event_types.filter((t) => typeof t === 'string');
      }
      if (typeof body.active === 'boolean') patch.active = body.active;
      if (typeof body.timeout_seconds === 'number' && body.timeout_seconds > 0) {
        if (body.timeout_seconds * 1000 > config.delivery.maxTimeoutMs) {
          return res.status(422).json(errorBody('validation_failed', 'timeout_seconds exceeds the maximum of ' + Math.floor(config.delivery.maxTimeoutMs / 1000), req.id));
        }
        patch.timeoutMs = Math.floor(body.timeout_seconds * 1000);
      }
      if (typeof body.max_attempts === 'number' && body.max_attempts > 0) {
        if (body.max_attempts > config.delivery.maxAttempts) {
          return res.status(422).json(errorBody('validation_failed', 'max_attempts exceeds the maximum of ' + config.delivery.maxAttempts, req.id));
        }
        patch.maxAttempts = Math.floor(body.max_attempts);
      }
      if (typeof body.base_delay_ms === 'number' && body.base_delay_ms >= 0) {
        patch.baseDelayMs = Math.floor(body.base_delay_ms);
      }
      if (typeof body.max_delay_ms === 'number' && body.max_delay_ms >= 0) {
        patch.maxDelayMs = Math.floor(body.max_delay_ms);
      }
      if (patch.baseDelayMs !== undefined && patch.maxDelayMs !== undefined && patch.maxDelayMs < patch.baseDelayMs) {
        return res.status(422).json(errorBody('validation_failed', 'max_delay_ms must be >= base_delay_ms', req.id));
      }
      if (body.max_concurrency !== undefined) {
        if (typeof body.max_concurrency !== 'number' || !Number.isInteger(body.max_concurrency) || body.max_concurrency < 0) {
          return res.status(422).json(errorBody('validation_failed', 'max_concurrency must be an integer >= 0 (0 = unlimited)', req.id));
        }
        patch.maxConcurrency = body.max_concurrency;
      }
      if (body.rate_limit_per_minute !== undefined) {
        if (typeof body.rate_limit_per_minute !== 'number' || !Number.isInteger(body.rate_limit_per_minute) || body.rate_limit_per_minute < 0) {
          return res.status(422).json(errorBody('validation_failed', 'rate_limit_per_minute must be an integer >= 0 (0 = unlimited)', req.id));
        }
        patch.rateLimitPerMinute = body.rate_limit_per_minute;
      }
      if (typeof body.url === 'string' && body.url.trim()) {
        const url = body.url.trim();
        let parsed;
        try {
          parsed = new URL(url);
        } catch {
          return res.status(422).json(errorBody('validation_failed', 'url must be a valid http(s) URL', req.id));
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return res.status(422).json(errorBody('validation_failed', 'url must use http or https', req.id));
        }
        const check = await validateDeliveryUrl(url);
        if (!check.ok) return res.status(422).json(errorBody('validation_failed', 'url rejected: ' + check.error, req.id));
        patch.url = url;
      }
      const updated = await store.updateEndpoint(req.params.id, req.organizationId, patch);
      if (!updated) return res.status(404).json(errorBody('not_found', 'Endpoint not found', req.id));
      await audit(req, res, 'endpoint.updated', 'endpoint', updated.id, { fields: Object.keys(patch) });
      return res.json({ endpoint: publicEndpoint(updated) });
    })
  );

  app.post(
    '/v1/endpoints/:id/rotate-secret',
    requireScope('endpoints:write'),
    asyncHandler(async (req, res) => {
      const existing = await store.getEndpoint(req.params.id, req.organizationId);
      if (!existing) return res.status(404).json(errorBody('not_found', 'Endpoint not found', req.id));
      const newSecret = 'whsec_' + crypto.randomBytes(12).toString('hex');
      const updated = await store.rotateEndpointSecret(req.params.id, req.organizationId, encryptSecret(newSecret));
      if (!updated) return res.status(404).json(errorBody('not_found', 'Endpoint not found', req.id));
      await audit(req, res, 'endpoint.secret_rotated', 'endpoint', updated.id, {});
      return res.json({
        endpoint: publicEndpoint(updated),
        signing_secret: newSecret,
        note: 'The previous secret remains valid for the overlap window; deliveries also carry x-signalmesh-signature-previous.',
      });
    })
  );

  app.delete(
    '/v1/endpoints/:id',
    requireScope('endpoints:write'),
    asyncHandler(async (req, res) => {
      const ep = await store.softDeleteEndpoint(req.params.id, req.organizationId);
      if (!ep) return res.status(404).json(errorBody('not_found', 'Endpoint not found', req.id));
      await audit(req, res, 'endpoint.deleted', 'endpoint', ep.id, { name: ep.name });
      return res.json({ deleted: true, id: ep.id });
    })
  );

  // ---- deliveries ------------------------------------------------------
  app.get(
    '/v1/deliveries',
    requireScope('deliveries:read'),
    asyncHandler(async (req, res) => {
      const filter = { organizationId: req.organizationId, limit: req.query.limit ? Math.min(parseInt(req.query.limit, 10) || 50, 200) : 50 };
      if (req.query.status) filter.status = String(req.query.status);
      if (req.query.event_id) filter.eventId = String(req.query.event_id);
      if (req.query.endpoint_id) filter.endpointId = String(req.query.endpoint_id);
      if (req.query.delivery_id) filter.deliveryId = String(req.query.delivery_id);
      if (req.query.cursor) filter.cursor = String(req.query.cursor);
      const result = await store.listDeliveries(filter);
      return res.json({ data: result.data.map(publicDelivery), next_cursor: result.next_cursor, total: result.total });
    })
  );

  app.get(
    '/v1/deliveries/:id',
    requireScope('deliveries:read'),
    asyncHandler(async (req, res) => {
      const result = await store.getDelivery(req.params.id, req.organizationId);
      if (!result) return res.status(404).json(errorBody('not_found', 'Delivery not found', req.id));
      const d = result.delivery;
      const attempts = await store.listAttempts(req.params.id, req.organizationId);
      return res.json({
        delivery: publicDelivery(d),
        attempts: attempts || [],
        event: result.event
          ? {
              id: result.event.id,
              event_type: result.event.eventType,
              data: result.event.data,
              occurred_at: result.event.occurredAt,
              metadata: result.event.metadata,
              created_at: result.event.createdAt,
            }
          : null,
        endpoint: result.endpoint
          ? {
              id: result.endpoint.id,
              name: result.endpoint.name,
              url: result.endpoint.url,
              active: result.endpoint.active,
              timeout_seconds: result.endpoint.timeoutMs ? result.endpoint.timeoutMs / 1000 : 10,
              max_attempts: result.endpoint.maxAttempts || 3,
            }
          : null,
      });
    })
  );

  /**
   * Attempt history. The worker has always persisted attempts, but they
   * were never readable - a customer could not find out why a webhook had
   * failed. This is the single most important debugging surface in a
   * delivery product.
   */
  app.get(
    '/v1/deliveries/:id/attempts',
    requireScope('deliveries:read'),
    asyncHandler(async (req, res) => {
      const attempts = await store.listAttempts(req.params.id, req.organizationId);
      if (attempts === null) return res.status(404).json(errorBody('not_found', 'Delivery not found', req.id));
      return res.json({ data: attempts, total: attempts.length });
    })
  );

  app.post(
    '/v1/deliveries/:id/replay',
    requireScope('deliveries:write'),
    asyncHandler(async (req, res) => {
      const result = await store.getDelivery(req.params.id, req.organizationId);
      if (!result) return res.status(404).json(errorBody('not_found', 'Delivery not found', req.id));
      const original = result.delivery;
      if (!REPLAYABLE_STATUSES.has(original.status)) {
        return res.status(409).json(errorBody('conflict', 'Delivery is not in a replayable state', req.id));
      }
      const now = nowIso();
      const replay = {
        id: genId('dlv'),
        organizationId: req.organizationId,
        eventId: original.eventId,
        eventType: original.eventType,
        endpointId: original.endpointId,
        status: 'pending',
        attemptCount: 0,
        nextAttemptAt: now,
        cancelRequested: false,
        replayOf: original.id,
        lastStatusCode: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
        attempts: [],
      };
      // The status check and the insert happen in one store operation so two
      // concurrent replays cannot both create a generation from the same row.
      const created = await store.insertReplayDelivery(original.id, req.organizationId, [...REPLAYABLE_STATUSES], replay);
      if (!created) {
        return res.status(409).json(errorBody('conflict', 'Delivery is not in a replayable state', req.id));
      }
      const reason = req.body && typeof req.body.reason === 'string' ? req.body.reason : null;
      await audit(req, res, 'delivery.replayed', 'delivery', original.id, { replay_delivery_id: created.id, reason });
      log('info', 'delivery_replayed', { organization_id: req.organizationId, delivery_id: original.id, replay_delivery_id: created.id, reason });
      return res.status(202).json({ delivery_id: created.id, status: 'pending', replay_of: original.id, reason });
    })
  );

  app.post(
    '/v1/deliveries/:id/cancel',
    requireScope('deliveries:write'),
    asyncHandler(async (req, res) => {
      const id = req.params.id;
      const reason = req.body && typeof req.body.reason === 'string' ? req.body.reason : null;
      const result = await store.getDelivery(id, req.organizationId);
      if (!result) return res.status(404).json(errorBody('not_found', 'Delivery not found', req.id));
      const original = result.delivery;
      if (TERMINAL_DELIVERY_STATUSES.has(original.status)) {
        return res.json({ delivery_id: id, status: original.status });
      }

      if (original.status === 'processing') {
        // Cooperative cancellation: flag the in-flight attempt so no further
        // attempt is scheduled, but never interrupt the HTTP request itself.
        const flagged = await store.requestCancellation(id, req.organizationId);
        if (!flagged) return res.status(409).json(errorBody('conflict', 'Delivery state changed', req.id));
        await audit(req, res, 'delivery.cancel_requested', 'delivery', id, { reason });
        return res.json({ delivery_id: id, status: 'processing', cancellation_requested: true });
      }

      // pending / retry_scheduled: a conditional update does the cancel in
      // one step, so a worker cannot overwrite it with its outcome.
      const cancelled = await store.cancelDelivery(id, req.organizationId);
      if (cancelled) {
        await audit(req, res, 'delivery.cancelled', 'delivery', id, { reason });
        return res.json({ delivery_id: id, status: 'cancelled' });
      }
      // Lost a race with the worker; report the current state if terminal.
      const fresh = await store.getDelivery(id, req.organizationId);
      if (fresh && TERMINAL_DELIVERY_STATUSES.has(fresh.delivery.status)) {
        return res.json({ delivery_id: id, status: fresh.delivery.status });
      }
      return res.status(409).json(errorBody('conflict', 'Delivery state changed', req.id));
    })
  );

  // ---- audit -----------------------------------------------------------
  app.get(
    '/v1/audit',
    requireScope('audit:read'),
    asyncHandler(async (req, res) => {
      const limit = req.query.limit ? Math.min(parseInt(req.query.limit, 10) || 50, 200) : 50;
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
      const result = await store.listAudit({ organizationId: req.organizationId, limit, cursor });
      return res.json({ data: result.data, next_cursor: result.next_cursor, total: result.total });
    })
  );

  if (config.dashboardEnabled) {
    app.get('/dashboard', (req, res) => {
      res.type('html').send(renderDashboard());
    });

    // Local demo receivers. Keep them opt-in with the dashboard so production
    // deployments do not expose unauthenticated demo surfaces.
    const demoHits = {};
    app.post(
      '/demo/orders',
      asyncHandler(async (req, res) => {
        const deliveryId = req.headers['x-signalmesh-delivery-id'];
        const result = deliveryId ? await store.getDelivery(deliveryId, null) : null;
        const rawSecrets = result && result.endpoint ? [result.endpoint.signingSecret, result.endpoint.signingSecretPrevious].filter(Boolean) : [];
        const secrets = rawSecrets.map((value) => decryptSecret(value));
        const sig = String(req.headers['x-signalmesh-signature'] || '');
        const ts = String(req.headers['x-signalmesh-timestamp'] || '');
        const tsNum = Number.parseInt(ts, 10);
        const toleranceSeconds = Math.max(1, parseInt(process.env.SIGNALMESH_WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS || '300', 10) || 300);
        if (!Number.isFinite(tsNum) || Math.abs(Math.floor(Date.now() / 1000) - tsNum) > toleranceSeconds) {
          return res.status(401).json({ error: 'stale_timestamp' });
        }
        const body = req.rawBody !== undefined ? req.rawBody : JSON.stringify(req.body);
        const ok = secrets.some((secret) => verifyDeliverySignature(secret, ts, sig, body));
        if (!ok) return res.status(401).json({ error: 'invalid_signature' });
        return res.json({ ok: true, received_at: new Date().toISOString() });
      })
    );

    app.post('/demo/orders-flaky', (req, res) => {
      demoHits.flaky = (demoHits.flaky || 0) + 1;
      if (demoHits.flaky <= 1) return res.status(500).json({ error: 'flaky failure' });
      return res.json({ ok: true, hit: demoHits.flaky });
    });

    app.post('/demo/orders-down', (req, res) => {
      res.status(500).json({ error: 'destination down' });
    });
  }

  // Optional scheduler-driven worker tick, for deployments that want an
  // external cron in addition to the in-process loop. Disabled unless a token
  // is configured.
  app.all(
    '/internal/worker-tick',
    asyncHandler(async (req, res) => {
      if (!config.internalToken) {
        return res.status(404).json(errorBody('not_found', 'Route not found', req.id));
      }
      const header = req.headers.authorization || '';
      const bearer = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
      const provided = bearer || req.headers['x-signalmesh-internal-token'] || '';
      if (!safeEqual(provided, config.internalToken)) {
        return res.status(401).json(errorBody('unauthorized', 'Invalid internal token', req.id));
      }
      await worker.tick();
      return res.json({ ok: true, worker_id: worker.workerId });
    })
  );

  app.use((req, res) => {
    res.status(404).json(errorBody('not_found', 'Route not found', req.id));
  });

  app.use((err, req, res, _next) => {
    const status = err && err.status ? err.status : 500;
    if (status >= 500) {
      log('error', 'internal_error', { request_id: req.id, error: String(err && err.message ? err.message : err) });
    }
    res.status(status).json(errorBody(status >= 500 ? 'internal_error' : 'request_error', status >= 500 ? 'Internal server error' : 'Bad request', req.id));
  });

  app.locals.worker = worker;
  return app;
}

module.exports = { createApp, asyncHandler };
