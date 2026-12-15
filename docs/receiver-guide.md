# Receiver guide

SignalMesh delivers webhooks with at-least-once semantics. Receivers must be
idempotent and must verify signatures.

## Headers

- `x-signalmesh-event-id` — stable event id (use for deduplication)
- `x-signalmesh-delivery-id` — delivery attempt target id
- `x-signalmesh-timestamp` — Unix timestamp (seconds) used in signature
- `x-signalmesh-signature` — `v1=<hex hmac-sha256>`
- `x-signalmesh-signature-previous` — present during secret overlap rotation

## Verification

1. Read the **raw request body bytes** (do not re-serialize JSON).
2. Reject stale timestamps (recommended window: 5 minutes).
3. Compute `v1=` + HMAC-SHA256(secret, `${timestamp}.${rawBody}`).
4. Compare using constant-time comparison.
5. During secret rotation, accept either current or previous signature.

## Example (Node.js)

```js
const crypto = require('crypto');

function verify({ secret, timestamp, signature, rawBody, toleranceSeconds = 300 }) {
  const ts = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - ts) > toleranceSeconds) return false;
  const expected = 'v1=' + crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
```

## Operational notes

- Return 2xx only after the side effect is durably recorded.
- Use `x-signalmesh-event-id` as the deduplication key.
- Retries may arrive after a timeout even if the previous attempt succeeded.
