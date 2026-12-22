// Small in-memory rate limits (one server instance). Keys are client IPs or user ids.
// Main job: make guessing a live 6-digit pairing code impractical, and stop floods.

// LIMITS_RELAXED=1 only for local automated tests (many pairings from one machine). Never set it on Render.
const RELAX = process.env.LIMITS_RELAXED === '1' ? 100 : 1;

class Limiter {
  constructor(max, windowMs) { this.max = max * RELAX; this.windowMs = windowMs; this.hits = new Map(); }
  /** Count one hit for key; false once the key is over its limit for the current window. */
  hit(key) {
    const now = Date.now();
    let h = this.hits.get(key);
    if (!h || h.reset <= now) { h = { n: 0, reset: now + this.windowMs }; this.hits.set(key, h); }
    h.n++;
    if (this.hits.size > 50_000) for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k);
    return h.n <= this.max;
  }
  retryAfterSec(key) { const h = this.hits.get(key); return h ? Math.max(1, Math.ceil((h.reset - Date.now()) / 1000)) : 1; }
}

// The live site sits behind Cloudflare + Render: CF-Connecting-IP is set by Cloudflare itself (a client can't
// override it). Locally there's no proxy, so fall back to the socket address.
const clientIp = (headers, socketAddr) => String(headers['cf-connecting-ip'] || headers['true-client-ip'] || socketAddr || 'unknown');
const ipOf = (req) => clientIp(req.headers, req.socket?.remoteAddress);

/** Express middleware: limit by IP (default) or by a key function. */
function limit(limiter, keyFn = ipOf, message = 'Too many requests. Please wait a bit and try again.') {
  return (req, res, next) => {
    const key = keyFn(req);
    if (limiter.hit(key)) return next();
    res.set('Retry-After', String(limiter.retryAfterSec(key))).status(429).json({ error: message });
  };
}

module.exports = {
  Limiter, limit, ipOf, clientIp,
  // Pairing: 10 tries per IP per 10 min, and 300 failed tries across everyone per 10 min (all codes) —
  // guessing one of a million codes that live 10 minutes is then hopeless.
  pairPerIp: new Limiter(10, 10 * 60_000),
  pairFailsGlobal: new Limiter(300, 10 * 60_000),
  apiPerIp: new Limiter(600, 60_000),          // any /api call: 600 per minute per IP
  wsPerIp: new Limiter(60, 60_000),
  reportPerIp: new Limiter(20, 60_000),          // browser failure reports per IP per minute
  trackPerIp: new Limiter(30, 60_000),           // click-count batches per IP per minute
  shareLookupPerIp: new Limiter(60, 10 * 60_000), // opening share links (guessing a 192-bit secret is hopeless anyway)
  shareCreatePerUser: new Limiter(30, 60 * 60_000),            // new WebSocket connections per IP per minute
  testAlertPerUser: new Limiter(10, 60_000),   // "Send test alert" (it pushes to phones)
  newCodePerUser: new Limiter(30, 60 * 60_000), // pairing codes created per user per hour
};
