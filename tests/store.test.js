'use strict';

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createJsonStore } = require('../src/store');

function tempStore() {
  const dataFile = path.join(os.tmpdir(), 'signalmesh-store-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.json');
  return { store: createJsonStore({ dataFile }), dataFile };
}

function endpoint(orgId, id) {
  const now = new Date().toISOString();
  return {
    id,
    organizationId: orgId,
    name: id,
    url: 'http://127.0.0.1:9/hook',
    eventTypes: ['*'],
    active: true,
    signingSecret: 'plain:whsec_x',
    timeoutMs: 1000,
    maxAttempts: 3,
    baseDelayMs: 10,
    maxDelayMs: 100,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
}

function delivery(orgId, eventId, endpointId, id) {
  const now = new Date().toISOString();
  return {
    id,
    organizationId: orgId,
    eventId,
    eventType: 'x',
    endpointId,
    status: 'pending',
    attemptCount: 0,
    nextAttemptAt: now,
    lastStatusCode: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    attempts: [],
  };
}

test('tenant isolation scopes events, endpoints and deliveries', async () => {
  const { store, dataFile } = tempStore();
  try {
    await store.init();
    const a = await store.createOrganization('a');
    const b = await store.createOrganization('b');
    await store.insertEndpoint(endpoint(a.id, 'ep_a'));
    await store.insertEndpoint(endpoint(b.id, 'ep_b'));

    const now = new Date().toISOString();
    await store.ingestEvent({
      event: { id: 'evt_a', organizationId: a.id, eventType: 'x', data: {}, occurredAt: null, metadata: {}, createdAt: now, deliveries: ['dlv_a'] },
      deliveries: [delivery(a.id, 'evt_a', 'ep_a', 'dlv_a')],
      idempotency: null,
    });

    const aEndpoints = await store.listEndpoints(a.id);
    assert.equal(aEndpoints.length, 1);
    assert.equal(aEndpoints[0].id, 'ep_a');
    const bEndpoints = await store.listEndpoints(b.id);
    assert.equal(bEndpoints.length, 1);
    assert.equal(bEndpoints[0].id, 'ep_b');
    assert.equal((await store.listEvents({ organizationId: a.id })).total, 1);
    assert.equal((await store.listEvents({ organizationId: b.id })).total, 0);
    assert.equal((await store.listDeliveries({ organizationId: b.id })).total, 0);
    assert.equal(await store.getDelivery('dlv_a', b.id), null);
    assert.equal(await store.getEndpoint('ep_a', b.id), null);
    assert.equal(await store.getEndpoint('ep_b', a.id), null);
  } finally {
    try {
      fs.unlinkSync(dataFile);
    } catch {
      /* ignore */
    }
  }
});

test('idempotent ingest returns duplicate for same hash and conflict for a different hash', async () => {
  const { store, dataFile } = tempStore();
  try {
    await store.init();
    const org = await store.createOrganization('a');
    const now = new Date().toISOString();
    const base = {
      event: { id: 'evt_1', organizationId: org.id, eventType: 'x', data: {}, occurredAt: null, metadata: {}, createdAt: now, deliveries: [] },
      deliveries: [],
      idempotency: { organizationId: org.id, operation: 'events', key: 'k1', requestHash: 'hash-1', responseBody: { event_id: 'evt_1' } },
    };
    const first = await store.ingestEvent(base);
    assert.equal(first.status, 'created');

    const dup = await store.ingestEvent(
      Object.assign({}, base, {
        event: Object.assign({}, base.event, { id: 'evt_2' }),
        idempotency: Object.assign({}, base.idempotency, { requestHash: 'hash-1', responseBody: { event_id: 'evt_2' } }),
      })
    );
    assert.equal(dup.status, 'duplicate');
    assert.equal(dup.responseBody.event_id, 'evt_1');

    const conflict = await store.ingestEvent(
      Object.assign({}, base, {
        event: Object.assign({}, base.event, { id: 'evt_3' }),
        idempotency: Object.assign({}, base.idempotency, { requestHash: 'hash-2', responseBody: { event_id: 'evt_3' } }),
      })
    );
    assert.equal(conflict.status, 'conflict');
  } finally {
    try {
      fs.unlinkSync(dataFile);
    } catch {
      /* ignore */
    }
  }
});

test('event listing paginates with a cursor', async () => {
  const { store, dataFile } = tempStore();
  try {
    await store.init();
    const org = await store.createOrganization('a');
    for (let i = 0; i < 3; i++) {
      await store.ingestEvent({
        event: { id: 'evt_' + i, organizationId: org.id, eventType: 'x', data: {}, occurredAt: null, metadata: {}, createdAt: new Date(Date.now() + i).toISOString(), deliveries: [] },
        deliveries: [],
        idempotency: null,
      });
    }
    const first = await store.listEvents({ organizationId: org.id, limit: 2 });
    assert.equal(first.data.length, 2);
    assert.ok(first.next_cursor);
    const second = await store.listEvents({ organizationId: org.id, limit: 2, cursor: first.next_cursor });
    assert.equal(second.data.length, 1);
  } finally {
    try {
      fs.unlinkSync(dataFile);
    } catch {
      /* ignore */
    }
  }
});

test('retention keeps events referenced by surviving deliveries', async () => {
  const { store, dataFile } = tempStore();
  try {
    await store.init();
    const org = await store.createOrganization('o');
    const old = new Date(Date.now() - 10 * 86400000).toISOString();
    const recent = new Date().toISOString();
    await store.ingestEvent({
      event: { id: 'evt_old', organizationId: org.id, eventType: 'x', data: { keep: true }, occurredAt: null, metadata: {}, createdAt: old, deliveries: ['dlv_recent'] },
      deliveries: [delivery(org.id, 'evt_old', 'ep', 'dlv_recent')],
      idempotency: null,
    });
    // Make the delivery recent but leave the event old.
    await store.updateDelivery('dlv_recent', org.id, { createdAt: recent, updatedAt: recent });

    const result = await store.sweepExpired({ eventDays: 1, deliveryDays: 30, auditDays: 0 });
    assert.equal(result.eventsRemoved, 0);
    assert.equal((await store.getEvent('evt_old', org.id)).id, 'evt_old');
    assert.equal((await store.listDeliveries({ organizationId: org.id })).total, 1);
  } finally {
    try {
      fs.unlinkSync(dataFile);
    } catch {
      /* ignore */
    }
  }
});

test('audit log is tenant scoped', async () => {
  const { store, dataFile } = tempStore();
  try {
    await store.init();
    const a = await store.createOrganization('a');
    const b = await store.createOrganization('b');
    await store.appendAudit({ organizationId: a.id, action: 'endpoint.created', resourceType: 'endpoint', resourceId: 'ep_a' });
    assert.equal((await store.listAudit({ organizationId: a.id })).total, 1);
    assert.equal((await store.listAudit({ organizationId: b.id })).total, 0);
  } finally {
    try {
      fs.unlinkSync(dataFile);
    } catch {
      /* ignore */
    }
  }
});

test('rotateEndpointSecret preserves the previous secret and is tenant scoped', async () => {
  const { store, dataFile } = tempStore();
  try {
    await store.init();
    const a = await store.createOrganization('a');
    const b = await store.createOrganization('b');
    await store.insertEndpoint(endpoint(a.id, 'ep_rotate'));

    const rotated = await store.rotateEndpointSecret('ep_rotate', a.id, 'enc:new-secret');
    assert.equal(rotated.signingSecret, 'enc:new-secret');
    assert.equal(rotated.signingSecretPrevious, 'plain:whsec_x');

    const crossTenant = await store.rotateEndpointSecret('ep_rotate', b.id, 'enc:hijack');
    assert.equal(crossTenant, null);
  } finally {
    try {
      fs.unlinkSync(dataFile);
    } catch {
      /* ignore */
    }
  }
});

test('atomic flush leaves the previous data file intact on write failure', async () => {
  const { store, dataFile } = tempStore();
  try {
    await store.init();
    await store.createOrganization('before');
    const before = fs.readFileSync(dataFile, 'utf8');

    const originalWrite = fs.writeSync;
    let failNext = true;
    const writeMock = mock.method(fs, 'writeSync', (fd, content, ...rest) => {
      if (failNext && String(content).includes('after')) {
        failNext = false;
        throw new Error('simulated disk failure');
      }
      return originalWrite(fd, content, ...rest);
    });
    try {
      await assert.rejects(store.createOrganization('after'), /simulated disk failure/);
    } finally {
      writeMock.mock.restore();
    }

    assert.equal(fs.readFileSync(dataFile, 'utf8'), before, 'the committed file must not be truncated by a failed write');
    const tempFiles = fs.readdirSync(path.dirname(dataFile)).filter((name) => name.startsWith('.' + path.basename(dataFile)) && name.endsWith('.tmp'));
    assert.deepEqual(tempFiles, [], 'failed writes must clean up their temp file');
  } finally {
    try {
      fs.unlinkSync(dataFile);
    } catch {
      /* ignore */
    }
  }
});

test('corrupt data file fails closed instead of starting with blank state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalmesh-corrupt-'));
  const dataFile = path.join(dir, 'db.json');
  fs.writeFileSync(dataFile, '{definitely not json');
  try {
    assert.throws(() => createJsonStore({ dataFile }), /SignalMesh data file is corrupt/);
    assert.equal(fs.readFileSync(dataFile, 'utf8'), '{definitely not json', 'a corrupt file must never be overwritten');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
