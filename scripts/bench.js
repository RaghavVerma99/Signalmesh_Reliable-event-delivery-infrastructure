'use strict';

/**
 * Simple local benchmark. Not a published benchmark claim.
 * Usage: node scripts/bench.js [baseUrl] [count]
 */
const base = (process.argv[2] || process.env.SIGNALMESH_BASE_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
const count = Math.max(1, parseInt(process.argv[3] || '100', 10) || 100);

async function main() {
  const keyRes = await fetch(base + '/v1/keys', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'bench' }) });
  const keyBody = await keyRes.json();
  if (keyRes.status !== 201) throw new Error('key create failed: ' + JSON.stringify(keyBody));
  const key = keyBody.key.key;
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + key };
  const t0 = Date.now();
  let ok = 0;
  for (let i = 0; i < count; i++) {
    const res = await fetch(base + '/v1/events', { method: 'POST', headers, body: JSON.stringify({ event_type: 'bench.event', data: { i } }) });
    if (res.status === 202) ok++;
  }
  const ms = Date.now() - t0;
  console.log(JSON.stringify({ count, ok, ms, rps: Number((ok / (ms / 1000)).toFixed(2)), msPerEvent: Number((ms / ok).toFixed(2)) }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
