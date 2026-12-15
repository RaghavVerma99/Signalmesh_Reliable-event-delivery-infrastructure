'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const dataFile = process.env.SIGNALMESH_DATA_FILE || path.join(__dirname, '..', 'data', 'db.json');
const out = process.argv[2];
if (!out) {
  console.error('Usage: node scripts/backup.js <backup-file>');
  process.exit(2);
}
if (!fs.existsSync(dataFile)) {
  console.error('Data file not found:', dataFile);
  process.exit(1);
}
const bytes = fs.readFileSync(dataFile);
JSON.parse(bytes.toString('utf8')); // verify parseable
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
fs.writeFileSync(out, bytes);
const sha = crypto.createHash('sha256').update(bytes).digest('hex');
console.log(JSON.stringify({ ok: true, dataFile, backup: out, bytes: bytes.length, sha256: sha }));
