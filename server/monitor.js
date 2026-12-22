// Live monitoring for the admin "Monitoring" page: endpoint health, dependency checks, process performance,
// WebSocket stats and recent failures (with the user they hit). In memory only — it restarts with the server.
const os = require('os');
const { monitorEventLoopDelay } = require('perf_hooks');

const startedAt = Date.now();
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();

// ---- CPU (this process), sampled every 10 s ----
let cpuPct = 0, lastCpu = process.cpuUsage(), lastCpuAt = Date.now();
setInterval(() => {
  const d = process.cpuUsage(lastCpu), dt = (Date.now() - lastCpuAt) * 1000;
  cpuPct = dt > 0 ? Math.round((100 * (d.user + d.system)) / dt) : 0;
  lastCpu = process.cpuUsage(); lastCpuAt = Date.now();
}, 10_000).unref();

// ---- recent failures (who, where, what) ----
const failures = []; // newest first, max 300
function failure({ userId = null, who = null, kind, where, detail = '' }) {
  failures.unshift({ at: Date.now(), userId, who, kind, where: String(where || '').slice(0, 120), detail: String(detail || '').slice(0, 300) });
  if (failures.length > 300) failures.length = 300;
}

// ---- HTTP endpoints ----
const routes = new Map(); // "GET /api/cameras/:id" -> stats
const norm = (p) => p.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ':id').replace(/\/[A-Za-z0-9_-]{32}(?=\/|$)/g, '/:token');
function http(req, res, next) {
  if (!req.path.startsWith('/api/')) return next();
  const t0 = process.hrtime.bigint();
  res.on('finish', () => {
    const rp = req.route?.path;
    const key = `${req.method} ${rp ? (Array.isArray(rp) ? rp[0] : req.baseUrl + rp) : norm(req.path)}`;
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    let r = routes.get(key);
    if (!r) { r = { n: 0, ok: 0, e4: 0, e5: 0, lat: [], lastAt: 0, last5xx: null }; routes.set(key, r); }
    r.n++; r.lastAt = Date.now();
    const st = res.statusCode;
    if (st >= 500) {
      r.e5++; r.last5xx = { at: Date.now(), status: st, detail: res.locals.err || '' };
      failure({ userId: req.user?.id, who: req.user?.email, kind: 'api', where: key, detail: `HTTP ${st}${res.locals.err ? ` · ${res.locals.err}` : ''}` });
    } else if (st >= 400) r.e4++; else r.ok++;
    r.lat.push(ms); if (r.lat.length > 300) r.lat.shift();
  });
  next();
}
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]); };
function endpoints() {
  return [...routes].map(([route, r]) => ({
    route, calls: r.n, ok: r.ok, clientErrors: r.e4, serverErrors: r.e5, p50: pct(r.lat, 50), p95: pct(r.lat, 95), lastAt: r.lastAt,
    last5xx: r.last5xx, status: r.e5 && r.last5xx && Date.now() - r.last5xx.at < 15 * 60_000 ? 'fail' : pct(r.lat, 95) > 2000 ? 'slow' : 'ok',
  })).sort((a, b) => (b.serverErrors - a.serverErrors) || (b.calls - a.calls));
}

// ---- WebSocket ----
const ws = { opened: { camera: 0, viewer: 0, guest: 0 }, authFailed: {}, closes: {} };
const wsOpened = (role) => { ws.opened[role] = (ws.opened[role] || 0) + 1; };
const wsAuthFailed = (reason) => { ws.authFailed[reason] = (ws.authFailed[reason] || 0) + 1; };
const wsClosed = (role, code) => { const k = `${role} ${code}`; ws.closes[k] = (ws.closes[k] || 0) + 1; };

// ---- dependencies: checked every minute (TURN every 5 min: each check mints credentials) ----
const deps = {}; // name -> { label, ok, ms, err, at, history:[{at, ok, ms}] }
const probes = []; // { name, label, everyMs, fn }
function addProbe(name, label, everyMs, fn) { probes.push({ name, label, everyMs, fn, next: 0 }); }
async function runProbes(force = false) {
  const now = Date.now();
  await Promise.all(probes.filter((p) => force || p.next <= now).map(async (p) => {
    p.next = now + p.everyMs;
    const t0 = Date.now(); let ok = true, err = null, note = null;
    try { note = (await p.fn()) || null; } catch (e) { ok = false; err = String(e.message || e).slice(0, 200); }
    const d = (deps[p.name] ||= { label: p.label, history: [] });
    Object.assign(d, { ok, ms: Date.now() - t0, err, note, at: Date.now() });
    d.history.push({ at: d.at, ok, ms: d.ms }); if (d.history.length > 60) d.history.shift();
    if (!ok) failure({ kind: 'dependency', where: p.label, detail: err });
  }));
}
setInterval(() => runProbes().catch(() => {}), 20_000).unref();
setTimeout(() => runProbes(true).catch(() => {}), 3000).unref();

// ---- web push results ----
const push = { sent: 0, failed: 0, gone: 0 };

function processStats() {
  const m = process.memoryUsage();
  return {
    uptimeSec: Math.round((Date.now() - startedAt) / 1000), node: process.version, pid: process.pid,
    rssMb: Math.round(m.rss / 1048576), heapUsedMb: Math.round(m.heapUsed / 1048576), heapTotalMb: Math.round(m.heapTotal / 1048576),
    cpuPct, loadAvg: os.loadavg().map((x) => Math.round(x * 100) / 100), cpus: os.cpus().length,
    hostFreeMb: Math.round(os.freemem() / 1048576), hostTotalMb: Math.round(os.totalmem() / 1048576),
    eventLoopP99Ms: Math.round(loop.percentile(99) / 1e6), eventLoopMaxMs: Math.round(loop.max / 1e6),
  };
}

module.exports = { http, failure, failures, endpoints, ws, wsOpened, wsAuthFailed, wsClosed, deps, addProbe, runProbes, push, processStats, startedAt };
