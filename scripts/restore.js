'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const dataFile = process.env.SIGNALMESH_DATA_FILE || path.join(__dirname, '..', 'data', 'db.json');
const src = process.argv[2];
if (!src) {
  console.error('Usage: node scripts/restore.js <backup-file>');
  process.exit(2);
}
if (!fs.existsSync(src)) {
  console.error('Backup file not found:', src);
  process.exit(1);
}
const bytes = fs.readFileSync(src);
JSON.parse(bytes.toString('utf8')); // verify parseable
fs.mkdirSync(path.dirname(path.resolve(dataFile)), { recursive: true });
const tmp = dataFile + '.restore.tmp';
fs.writeFileSync(tmp, bytes);
fs.renameSync(tmp, dataFile);
const sha = crypto.createHash('sha256').update(bytes).digest('hex');
console.log(JSON.stringify({ ok: true, restoredTo: dataFile, source: src, bytes: bytes.length, sha256: sha }));
console.log('Restart the SignalMesh process and verify /readyz and /healthz/workers.');
