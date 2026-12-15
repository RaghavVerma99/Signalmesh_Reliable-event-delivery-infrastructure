'use strict';

const crypto = require('crypto');
const dns = require('dns');
const net = require('net');

const IS_PRODUCTION = (process.env.SIGNALMESH_ENV || 'development').toLowerCase() === 'production';
const MAX_RESPONSE_BYTES = Math.max(0, parseInt(process.env.SIGNALMESH_MAX_RESPONSE_BYTES || '16384', 10) || 16384);

const API_KEY_PEPPER = process.env.SIGNALMESH_API_KEY_PEPPER || '';

function readKey(value, label) {
  if (!value) return null;
  if (!/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(label + ' must be 32 bytes of hexadecimal');
  }
  return Buffer.from(value, 'hex');
}

// Ciphertexts carry a short key ID so the previous key can stay available
// during rotation instead of making every stored webhook secret unreadable.
const SECRET_ENCRYPTION_KEY = readKey(process.env.SIGNALMESH_SECRET_ENCRYPTION_KEY || '', 'SIGNALMESH_SECRET_ENCRYPTION_KEY');
const PREVIOUS_SECRET_ENCRYPTION_KEY = readKey(process.env.SIGNALMESH_SECRET_ENCRYPTION_KEY_PREVIOUS || '', 'SIGNALMESH_SECRET_ENCRYPTION_KEY_PREVIOUS');
const SECRET_KEYS = new Map();
if (SECRET_ENCRYPTION_KEY) SECRET_KEYS.set(secretKeyId(SECRET_ENCRYPTION_KEY), SECRET_ENCRYPTION_KEY);
if (PREVIOUS_SECRET_ENCRYPTION_KEY) SECRET_KEYS.set(secretKeyId(PREVIOUS_SECRET_ENCRYPTION_KEY), PREVIOUS_SECRET_ENCRYPTION_KEY);

function secretKeyId(key) {
  const chosen = key || SECRET_ENCRYPTION_KEY;
  if (!chosen) return null;
  return crypto.createHash('sha256').update(chosen).digest('hex').slice(0, 8);
}

if (IS_PRODUCTION && !SECRET_ENCRYPTION_KEY) {
  throw new Error('SIGNALMESH_SECRET_ENCRYPTION_KEY is required in production');
}

// `BlockList.addCIDR()` was only added in Node 26.8. The project supports
// Node 22+, so use `addSubnet()` (available since Node 15) with explicit
// network/prefix/family values. Same rules, portable across all runtimes.
const BLOCKED_NETWORKS = [
  ['10.0.0.0', 8, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['0.0.0.0', 8, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'],
  ['240.0.0.0', 4, 'ipv4'],
  ['::1', 128, 'ipv6'],
  ['::', 128, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['ff00::', 8, 'ipv6'],
];
const blockList = new net.BlockList();
for (const [network, prefix, family] of BLOCKED_NETWORKS) {
  blockList.addSubnet(network, prefix, family);
}

const BLOCKED_OUTBOUND_PORTS = new Set([21, 22, 23, 25, 53, 110, 143, 3306, 5432, 6379, 27017, 15672]);

function parseAllowedOutboundPorts(raw) {
  if (!raw || !String(raw).trim()) return null;
  const ports = String(raw)
    .split(',')
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0 && n <= 65535);
  return ports.length ? new Set(ports) : null;
}

const ALLOWED_OUTBOUND_PORTS = parseAllowedOutboundPorts(process.env.SIGNALMESH_ALLOWED_OUTBOUND_PORTS || '');

function isBlockedIp(ip) {
  try {
    const family = String(ip).includes(':') ? 'ipv6' : 'ipv4';
    return blockList.check(ip, family);
  } catch {
    // An address we cannot parse is treated as unsafe.
    return true;
  }
}

function isLoopbackIp(ip) {
  const s = String(ip);
  if (s.includes(':')) {
    const clean = s.toLowerCase();
    return clean === '::1' || clean.startsWith('::ffff:127.');
  }
  const parts = s.split('.');
  if (parts.length !== 4) return false;
  const first = parseInt(parts[0], 10);
  return first === 127;
}

/**
 * Address policy shared by registration-time and connection-time checks.
 * Loopback is permitted only outside production (local demos/tests).
 */
function isAllowedAddress(ip) {
  const loopback = isLoopbackIp(ip);
  const blocked = isBlockedIp(ip);
  return !blocked || (loopback && !IS_PRODUCTION);
}

/**
 * Custom DNS lookup for outbound HTTP clients. Validates the address that
 * is actually used for the connection, closing the DNS-rebinding window
 * between a pre-flight resolve and the real connect.
 */
function createSafeLookup() {
  return function safeLookup(hostname, options, callback) {
    const opts = typeof options === 'function' ? {} : options || {};
    const cb = typeof options === 'function' ? options : callback;
    const lookupOpts = { all: true };
    if (opts.family === 4 || opts.family === 6) lookupOpts.family = opts.family;

    dns.lookup(hostname, lookupOpts, (err, addresses) => {
      if (err) return cb(err);
      const list = Array.isArray(addresses) ? addresses : [addresses];
      const allowed = list.filter((entry) => isAllowedAddress(entry.address));
      if (!allowed.length) {
        const blocked = new Error('blocked_address');
        blocked.code = 'blocked_address';
        return cb(blocked);
      }
      return cb(null, allowed[0].address, allowed[0].family);
    });
  };
}

async function resolveHostname(hostname) {
  const candidate = String(hostname || '')
    .trim()
    .toLowerCase();
  const isIpLiteral = candidate.includes(':') || /^(\d{1,3}\.){3}\d{1,3}$/.test(candidate);
  let ips;
  if (isIpLiteral) {
    ips = [candidate];
  } else if (candidate === 'localhost' || candidate.endsWith('.localhost')) {
    ips = ['127.0.0.1', '::1'];
  } else {
    const results = [];
    const [v4, v6] = await Promise.allSettled([dns.promises.resolve4(hostname), dns.promises.resolve6(hostname)]);
    if (v4.status === 'fulfilled') results.push(...v4.value);
    if (v6.status === 'fulfilled') results.push(...v6.value);
    if (results.length === 0) return { ok: false, error: 'dns_resolution_failed' };
    ips = results;
  }
  return { ok: true, ips };
}

async function validateDeliveryUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'invalid_protocol' };
  }
  if (IS_PRODUCTION && parsed.protocol !== 'https:') {
    return { ok: false, error: 'https_required' };
  }
  const port = parsed.port ? parseInt(parsed.port, 10) : parsed.protocol === 'https:' ? 443 : 80;
  if (!Number.isNaN(port) && BLOCKED_OUTBOUND_PORTS.has(port)) {
    return { ok: false, error: 'blocked_port' };
  }
  if (!Number.isNaN(port) && ALLOWED_OUTBOUND_PORTS && !ALLOWED_OUTBOUND_PORTS.has(port)) {
    return { ok: false, error: 'blocked_port' };
  }
  const hostname = parsed.hostname;
  if (!hostname) {
    return { ok: false, error: 'missing_hostname' };
  }
  const resolved = await resolveHostname(hostname);
  if (!resolved.ok) {
    return { ok: false, error: resolved.error };
  }
  for (const ip of resolved.ips) {
    const loopback = isLoopbackIp(ip);
    const unsafe = isBlockedIp(ip);
    if (unsafe && !(loopback && !IS_PRODUCTION)) {
      return { ok: false, error: 'blocked_address' };
    }
  }
  return { ok: true, ips: resolved.ips, url: parsed.toString() };
}

/**
 * Re-check a destination URL immediately before an outbound delivery.
 *
 * Defeats DNS rebinding by resolving + validating the connected IP at
 * delivery time rather than only at registration time. Does not re-apply
 * the production HTTPS-only policy (that is a registration-time concern);
 * it only re-applies network-level address/port safety.
 */
async function recheckDeliveryDestination(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'invalid_protocol' };
  }
  if (IS_PRODUCTION && parsed.protocol !== 'https:') {
    return { ok: false, error: 'https_required' };
  }
  const port = parsed.port ? parseInt(parsed.port, 10) : parsed.protocol === 'https:' ? 443 : 80;
  if (!Number.isNaN(port) && BLOCKED_OUTBOUND_PORTS.has(port)) {
    return { ok: false, error: 'blocked_port' };
  }
  if (!Number.isNaN(port) && ALLOWED_OUTBOUND_PORTS && !ALLOWED_OUTBOUND_PORTS.has(port)) {
    return { ok: false, error: 'blocked_port' };
  }
  const hostname = parsed.hostname;
  if (!hostname) {
    return { ok: false, error: 'missing_hostname' };
  }
  const resolved = await resolveHostname(hostname);
  if (!resolved.ok) {
    return { ok: false, error: resolved.error };
  }
  for (const ip of resolved.ips) {
    const loopback = isLoopbackIp(ip);
    const unsafe = isBlockedIp(ip);
    if (unsafe && !(loopback && !IS_PRODUCTION)) {
      return { ok: false, error: 'blocked_address' };
    }
  }
  return { ok: true, ips: resolved.ips, url: parsed.toString() };
}

function hashApiKey(token) {
  return crypto.createHmac('sha256', API_KEY_PEPPER).update(token).digest('hex');
}

function encryptSecret(plaintext) {
  if (!SECRET_ENCRYPTION_KEY) {
    // Development-only fallback. Production requires SIGNALMESH_SECRET_ENCRYPTION_KEY.
    return 'plain:' + plaintext;
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', SECRET_ENCRYPTION_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([iv, tag, encrypted]).toString('base64');
  return 'enc:v1:' + secretKeyId(SECRET_ENCRYPTION_KEY) + ':' + payload;
}

function decryptWith(key, data) {
  if (data.length < 28) throw new Error('invalid encrypted secret');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
}

function decryptSecret(ciphertextB64) {
  if (typeof ciphertextB64 !== 'string') {
    return ciphertextB64;
  }
  if (ciphertextB64.startsWith('plain:')) {
    return ciphertextB64.slice('plain:'.length);
  }
  if (!ciphertextB64.startsWith('enc:')) {
    // Legacy plaintext value stored before encryption was introduced.
    return ciphertextB64;
  }
  const parts = ciphertextB64.split(':');
  let key;
  let payload;
  if (parts[1] === 'v1' && parts.length === 4) {
    key = SECRET_KEYS.get(parts[2]);
    if (!key) {
      throw new Error('unknown secret key id ' + parts[2] + '; set SIGNALMESH_SECRET_ENCRYPTION_KEY_PREVIOUS during rotation');
    }
    payload = parts[3];
  } else {
    // Legacy `enc:<base64>` written before key IDs were introduced. Try each
    // configured key because we cannot know which one produced it.
    payload = parts.slice(1).join(':');
    const data = Buffer.from(payload, 'base64');
    for (const candidate of [SECRET_ENCRYPTION_KEY, PREVIOUS_SECRET_ENCRYPTION_KEY]) {
      if (!candidate) continue;
      try {
        return decryptWith(candidate, data);
      } catch {
        /* try the next key */
      }
    }
    throw new Error('unable to decrypt secret with any configured key');
  }
  return decryptWith(key, Buffer.from(payload, 'base64'));
}

function signDelivery(secret, timestamp, body) {
  const signature = crypto
    .createHmac('sha256', secret)
    .update(timestamp + '.' + body)
    .digest('hex');
  return 'v1=' + signature;
}

function verifyDeliverySignature(secret, timestamp, signature, body) {
  const expected = signDelivery(secret, timestamp, body);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature || '', 'utf8');
  if (a.length === 0 || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  IS_PRODUCTION,
  MAX_RESPONSE_BYTES,
  isBlockedIp,
  isLoopbackIp,
  validateDeliveryUrl,
  recheckDeliveryDestination,
  isAllowedAddress,
  createSafeLookup,
  hashApiKey,
  secretKeyId,
  encryptSecret,
  decryptSecret,
  signDelivery,
  verifyDeliverySignature,
};
