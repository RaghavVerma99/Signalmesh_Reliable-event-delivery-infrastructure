'use strict';

/**
 * Failure-injection suite.
 *
 * These tests exercise the guarantees the README makes about durability:
 * a failed write must not corrupt committed state, abandoned temp files must
 * not be mistaken for committed data, and a worker killed mid-attempt must
 * not lose work. They deliberately use real files and, where useful, a real
 * child process that is SIGKILLed.
 */

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createJsonStore } = require('../src/store');
const { createWorker } = require('../src/worker');

// eslint-disable-next-line no-control-regex -- asserting that stored excerpts contain none
const CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'signalmesh-failure-'));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function readState(dataFile) {
  return JSON.parse(fs.readFileSync(dataFile, 'utf8'));
}

function tempFiles(dataFile) {
  const dir = path.dirname(dataFile);
  const prefix = '.' + path.basename(dataFile) + '.';
  return fs.readdirSync(dir).filter((name) => name.startsWith(prefix) && name.endsWith('.tmp'));
}

function failure(code, message) {
  return Object.assign(new Error(message || code), { code });
}

async function seedDelivery(store, url) {
  const now = new Date().toISOString();
  const org = await store.createOrganization('failure-test');
  const endpoint = await store.insertEndpoint({
    id: 'ep_failure',
    organizationId: org.id,
    name: 'failure',
    url,
    eventTypes: ['x'],
    active: true,
    signingSecret: 'plain:whsec_failure',
    timeoutMs: 2000,
    maxAttempts: 3,
    baseDelayMs: 10,
    maxDelayMs: 100,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  });
  const event = {
    id: 'evt_failure',
    organizationId: org.id,
    eventType: 'x',
    data: {},
    occurredAt: null,
    metadata: {},
    createdAt: now,
    deliveries: ['dlv_failure'],
  };
  const delivery = {
    id: 'dlv_failure',
    organizationId: org.id,
    eventId: event.id,
    eventType: 'x',
    endpointId: endpoint.id,
    status: 'pending',
    attemptCount: 0,
    nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
    lastStatusCode: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    attempts: [],
  };
  await store.ingestEvent({ event, deliveries: [delivery], idempotency: null });
  return { org, endpoint, event, delivery };
}

function attempt(number, statusCode) {
  const now = new Date().toISOString();
  return {
    attemptNumber: number,
    startedAt: now,
    finishedAt: now,
    statusCode,
    durationMs: 5,
    errorClass: null,
    responseExcerpt: null,
  };
}

test('fsync failure leaves the committed data file intact and cleans the temp file', async () => {
  const dir = tempDir();
  const dataFile = path.join(dir, 'db.json');
  try {
    const store = createJsonStore({ dataFile });
    await store.init();
    await store.createOrganization('committed');
    const before = fs.readFileSync(dataFile);

    const failing = mock.method(fs, 'fsyncSync', () => {
      throw failure('ENOSPC', 'ENOSPC: no space left on device, fsync');
    });
    try {
      await assert.rejects(store.createOrganization('lost'), /ENOSPC/);
    } finally {
      failing.mock.restore();
    }

    assert.deepEqual(fs.readFileSync(dataFile), before, 'a failed fsync must not change committed bytes');
    assert.deepEqual(tempFiles(dataFile), [], 'the aborted write must remove its temp file');

    const reopened = createJsonStore({ dataFile });
    await reopened.init();
    assert.equal(readState(dataFile).organizations.length, 1);
    assert.equal(readState(dataFile).organizations[0].name, 'committed');
  } finally {
    cleanup(dir);
  }
});

test('rename failure leaves the committed data file intact and cleans the temp file', async () => {
  const dir = tempDir();
  const dataFile = path.join(dir, 'db.json');
  try {
    const store = createJsonStore({ dataFile });
    await store.init();
    await store.createOrganization('committed');
    const before = fs.readFileSync(dataFile);

    const failing = mock.method(fs, 'renameSync', () => {
      throw failure('EIO', 'EIO: i/o error, rename');
    });
    try {
      await assert.rejects(store.createOrganization('lost'), /EIO/);
    } finally {
      failing.mock.restore();
    }

    assert.deepEqual(fs.readFileSync(dataFile), before);
    assert.deepEqual(tempFiles(dataFile), []);
    assert.equal(readState(dataFile).organizations.length, 1);
  } finally {
    cleanup(dir);
  }
});

test('an abandoned temp file is ignored on restart and cannot shadow committed data', async () => {
  const dir = tempDir();
  const dataFile = path.join(dir, 'db.json');
  try {
    const store = createJsonStore({ dataFile });
    await store.init();
    await store.createOrganization('committed');

    // Simulate a crash between writing the temp file and renaming it.
    const abandoned = path.join(dir, '.' + path.basename(dataFile) + '.' + process.pid + '.tmp');
    fs.writeFileSync(
      abandoned,
      JSON.stringify({
        organizations: [{ id: 'org_ghost', name: 'ghost', createdAt: new Date().toISOString() }],
        keys: [],
        events: [],
        endpoints: [],
        deliveries: [],
        idempotency: {},
        audit: [],
        worker_heartbeats: [],
      })
    );

    const reopened = createJsonStore({ dataFile });
    await reopened.init();
    const state = readState(dataFile);
    assert.equal(state.organizations.length, 1);
    assert.equal(state.organizations[0].name, 'committed');

    // A later write reuses the same temp path and replaces the leftover bytes.
    await reopened.createOrganization('second');
    const after = readState(dataFile);
    assert.deepEqual(after.organizations.map((org) => org.name).sort(), ['committed', 'second']);
    assert.deepEqual(tempFiles(dataFile), []);
  } finally {
    cleanup(dir);
  }
});

test('a corrupt committed file fails closed even when a parseable temp file exists', () => {
  const dir = tempDir();
  const dataFile = path.join(dir, 'db.json');
  try {
    fs.writeFileSync(dataFile, '{this is not json');
    fs.writeFileSync(path.join(dir, '.' + path.basename(dataFile) + '.999.tmp'), JSON.stringify({ organizations: [{ id: 'org_rescue', name: 'rescue' }] }));

    assert.throws(() => createJsonStore({ dataFile }), /SignalMesh data file is corrupt/);
    assert.equal(fs.readFileSync(dataFile, 'utf8'), '{this is not json', 'restart must not overwrite the corrupt file');
  } finally {
    cleanup(dir);
  }
});

test('a worker killed after claiming a delivery is recovered and the delivery is sent once', { timeout: 15000 }, async () => {
  const dir = tempDir();
  const dataFile = path.join(dir, 'db.json');
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const persistent = createJsonStore({ dataFile });
    await persistent.init();
    await seedDelivery(persistent, 'http://127.0.0.1:' + port + '/hook');

    // Claim with a very short lease, then SIGKILL the process so the claim is
    // on disk but the attempt never starts.
    const script = [
      "const { createStore } = require(process.argv[1] + '/src/storage/json');",
      'const store = createStore({ dataFile: process.argv[2] });',
      "store.init().then(() => store.claimDueDelivery('crashed-worker', 10)).then(() => process.kill(process.pid, 'SIGKILL'));",
    ].join('\n');
    const child = spawnSync(process.execPath, ['-e', script, path.join(__dirname, '..'), dataFile], { encoding: 'utf8', timeout: 10000 });
    assert.equal(child.signal, 'SIGKILL', 'the child should die abruptly after claiming: ' + child.stderr);

    const onDisk = readState(dataFile);
    assert.equal(onDisk.deliveries[0].status, 'processing');
    assert.equal(onDisk.deliveries[0].lockedBy, 'crashed-worker');

    await new Promise((resolve) => setTimeout(resolve, 30));
    const restarted = createJsonStore({ dataFile });
    await restarted.init();
    assert.equal(await restarted.reclaimExpiredLeases(), 1);

    const worker = createWorker(restarted, { workerId: 'restarted-worker' });
    const claimed = await restarted.claimDueDelivery('restarted-worker', 30000);
    assert.ok(claimed, 'the reclaimed delivery must be claimable');
    const result = await worker.runAttempt(claimed);
    assert.equal(result.delivery.status, 'succeeded');
    assert.equal(received.length, 1, 'the crashed worker must not have sent the request');
    assert.equal(readState(dataFile).deliveries[0].status, 'succeeded');
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    cleanup(dir);
  }
});

test('a failed attempt write is recoverable instead of being half-committed', async () => {
  const dir = tempDir();
  const dataFile = path.join(dir, 'db.json');
  try {
    const store = createJsonStore({ dataFile });
    await store.init();
    await seedDelivery(store, 'http://127.0.0.1:9/never');
    const claimed = await store.claimDueDelivery('worker-failing-flush', 10);
    assert.ok(claimed);

    const failing = mock.method(fs, 'fsyncSync', () => {
      throw failure('EIO', 'EIO: i/o error, fsync');
    });
    try {
      await assert.rejects(
        store.recordAttempt({
          deliveryId: 'dlv_failure',
          workerId: 'worker-failing-flush',
          attempt: attempt(1, 200),
          outcome: { type: 'succeeded', error: null, statusCode: 200 },
        }),
        /EIO/
      );
    } finally {
      failing.mock.restore();
    }

    const onDisk = readState(dataFile).deliveries[0];
    assert.equal(onDisk.status, 'processing', 'the claim is the last committed state');
    assert.equal(onDisk.attemptCount, 0);
    assert.deepEqual(onDisk.attempts, []);

    await new Promise((resolve) => setTimeout(resolve, 20));
    const restarted = createJsonStore({ dataFile });
    await restarted.init();
    assert.equal(await restarted.reclaimExpiredLeases(), 1);
    assert.ok(await restarted.claimDueDelivery('worker-retry', 30000), 'the delivery must be retryable after restart');
  } finally {
    cleanup(dir);
  }
});

test('untrusted response bodies are capped and stripped of control characters', { timeout: 10000 }, async () => {
  const body = Buffer.concat([Buffer.from('\x00\x07\x1bstart-'), Buffer.alloc(20000, 0x78)]);
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const dir = tempDir();
  const dataFile = path.join(dir, 'db.json');
  try {
    const store = createJsonStore({ dataFile });
    await store.init();
    await seedDelivery(store, 'http://127.0.0.1:' + port + '/hook');
    const worker = createWorker(store, { workerId: 'w-excerpt' });
    const claimed = await store.claimDueDelivery('w-excerpt', 30000);
    const result = await worker.runAttempt(claimed);
    assert.equal(result.delivery.status, 'succeeded');

    const attempts = await store.listAttempts('dlv_failure', null);
    const excerpt = attempts[0].response_excerpt;
    assert.ok(excerpt && excerpt.length > 0);
    assert.doesNotMatch(excerpt, CONTROL_CHARS);
    assert.ok(excerpt.length <= 16384, 'stored excerpt must respect SIGNALMESH_MAX_RESPONSE_BYTES');
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    cleanup(dir);
  }
});
