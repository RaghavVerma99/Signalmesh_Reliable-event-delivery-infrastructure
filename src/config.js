'use strict';

const path = require('path');

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function bool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1';
}

const env = (process.env.SIGNALMESH_ENV || 'development').toLowerCase();
const isProduction = env === 'production';

/** Fail fast instead of starting a production process with unsafe defaults. */
function assertProductionConfig() {
  if (!isProduction) return;
  const configuredDataFile = process.env.SIGNALMESH_DATA_FILE;
  if (!configuredDataFile || !path.isAbsolute(configuredDataFile)) {
    throw new Error('SIGNALMESH_DATA_FILE must be explicitly set to an absolute path in production');
  }
  if (!/^[0-9a-fA-F]{64}$/.test(process.env.SIGNALMESH_API_KEY_PEPPER || '')) {
    throw new Error('SIGNALMESH_API_KEY_PEPPER must be 32 bytes of hexadecimal in production');
  }
}

module.exports = {
  env,
  isProduction,
  assertProductionConfig,
  host: process.env.HOST || '0.0.0.0',
  port: int('PORT', 8080),
  dataFile: process.env.SIGNALMESH_DATA_FILE || path.join(__dirname, '..', 'data', 'db.json'),
  worker: {
    concurrency: Math.max(1, int('SIGNALMESH_WORKER_CONCURRENCY', 4)),
    pollIntervalMs: Math.max(50, int('SIGNALMESH_WORKER_POLL_INTERVAL_MS', 1000)),
    leaseMs: Math.max(1, int('SIGNALMESH_WORKER_LEASE_MS', 15000)),
  },
  // Heartbeats older than this are treated as dead workers.
  workerHealthMaxAgeMs: Math.max(1000, int('SIGNALMESH_WORKER_HEALTH_MAX_AGE_MS', 60000)),
  rateLimit: {
    enabled: bool('SIGNALMESH_RATE_LIMIT', true),
    perMinute: Math.max(1, int('SIGNALMESH_RATE_LIMIT_PER_MINUTE', 600)),
    burst: Math.max(1, int('SIGNALMESH_RATE_LIMIT_BURST', 120)),
    idleTtlMs: Math.max(1000, int('SIGNALMESH_RATE_LIMIT_IDLE_TTL_MS', 600000)),
  },
  idempotencyTtlMs: Math.max(0, int('SIGNALMESH_IDEMPOTENCY_TTL_MS', 24 * 60 * 60 * 1000)),
  internalToken: process.env.SIGNALMESH_INTERNAL_TOKEN || null,
  dashboardEnabled: bool('SIGNALMESH_ENABLE_DASHBOARD', !isProduction),
  delivery: {
    // Upper bound for a per-endpoint timeout. Without a cap a tenant could
    // set a timeout longer than the worker lease and cause duplicate
    // deliveries (the lease would expire while the attempt was still in
    // flight and a second worker would claim it).
    maxTimeoutMs: Math.max(1000, int('SIGNALMESH_MAX_ENDPOINT_TIMEOUT_MS', 60000)),
    maxAttempts: Math.max(1, int('SIGNALMESH_MAX_ENDPOINT_ATTEMPTS', 20)),
    maxEventTypes: Math.max(1, int('SIGNALMESH_MAX_EVENT_TYPES', 100)),
    // 0 means unlimited. Per-endpoint values can be set lower via the API.
    defaultMaxConcurrency: Math.max(0, int('SIGNALMESH_ENDPOINT_MAX_CONCURRENCY', 0)),
    defaultRateLimitPerMinute: Math.max(0, int('SIGNALMESH_ENDPOINT_RATE_LIMIT_PER_MINUTE', 0)),
  },
  retention: {
    // Rows older than this are removed by the maintenance sweep.
    eventDays: Math.max(0, int('SIGNALMESH_RETENTION_EVENT_DAYS', 30)),
    deliveryDays: Math.max(0, int('SIGNALMESH_RETENTION_DELIVERY_DAYS', 30)),
    auditDays: Math.max(0, int('SIGNALMESH_RETENTION_AUDIT_DAYS', 90)),
    sweepIntervalMs: Math.max(60000, int('SIGNALMESH_SWEEP_INTERVAL_MS', 15 * 60 * 1000)),
  },
  shutdownTimeoutMs: Math.max(1000, int('SIGNALMESH_SHUTDOWN_TIMEOUT_MS', 30000)),
  log: {
    level: process.env.SIGNALMESH_LOG_LEVEL || 'info',
  },
};
