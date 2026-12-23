// vhmon server: accounts API, pairing, ICE servers, and WebRTC signaling.
// Media never passes through here: it only relays offers/answers/ICE as JSON.
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');
const db = require('./db');
const policy = require('./policy');
const webpush = require('web-push');
const limits = require('./limits');

const PORT = Number(process.env.PORT || 8080);
// Cloudflare TURN: set these on the host only (Render dashboard). Never commit them.
const CF_TURN_KEY_ID = process.env.CF_TURN_KEY_ID || '';
const CF_TURN_API_TOKEN = process.env.CF_TURN_API_TOKEN || '';
const TURN_TTL_SEC = Number(process.env.TURN_TTL_SEC || 24 * 3600);
const STUN_URLS = (process.env.STUN_URLS || 'stun:stun.l.google.com:19302').split(',').filter(Boolean);
const WEB = path.join(__dirname, '..', 'web');
// Web push (free): VAPID keys are set on the host only. Generate once with `npx web-push generate-vapid-keys`.
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const pushReady = !!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
if (pushReady) webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://vhmon.onrender.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

const monitor = require('./monitor');
const app = express();
app.use(monitor.http); // per-endpoint calls, errors, latency (admin → Monitoring)
app.use(express.json({ limit: '32kb' }));
app.use('/api', limits.limit(limits.apiPerIp));
app.use(express.static(WEB));
// supabase-js for the browser, served from our own origin (no third-party CDN).
app.get('/vendor/supabase.js', (_req, res) => res.sendFile(require.resolve('@supabase/supabase-js/dist/umd/supabase.js')));

// Async route errors → JSON. UserError messages are safe to show; anything else is logged, not leaked.
const route = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => {
  if (e instanceof db.UserError) return res.status(e.status).json({ error: e.message });
  console.error(req.method, req.path, e.message || e);
  res.locals.err = String(e.message || e).slice(0, 200); // shown to the admin on the Monitoring page
  res.status(500).json({ error: 'Something went wrong. Try again.' });
});

app.use('/api', (req, res, next) => (db.configured ? next() : res.status(503).json({ error: 'Accounts are not configured on this server.' })));

// Public config for the browser. The publishable key is designed to be public; RLS blocks it from our tables.
app.get('/api/config', (_req, res) => res.json({
  supabaseUrl: db.SUPABASE_URL, supabaseKey: db.PUBLISHABLE_KEY, personas: db.PERSONAS,
  detectors: policy.DETECTORS, vapidPublicKey: pushReady ? VAPID_PUBLIC_KEY : null,
}));

// ---- account (signed-in user) -------------------------------------------------
const bearer = (req) => (req.get('authorization') || '').replace(/^Bearer\s+/i, '') || null;
const SUPPORT = 'WhatsApp +91 72592 55869 or vitacasahealthindia@gmail.com';
const statusError = (st) => (st === 'paused' ? `Your account is paused. To use vhmon again, contact support: ${SUPPORT}.`
  : `Your account is blocked. If you think this is a mistake, contact support: ${SUPPORT}.`);
const signedIn = route(async (req, res, next) => {
  req.user = await db.userFromToken(bearer(req));
  if (!req.user) return res.status(401).json({ error: 'Please sign in again.' });
  // Paused/blocked accounts can't sign in (Supabase ban) — and a session that was already open stops working too.
  req.profile = await db.getProfileCached(req.user.id);
  if (req.profile && req.profile.status !== 'active') return res.status(403).json({ error: statusError(req.profile.status), code: `account-${req.profile.status}` });
  next();
});
const adminOnly = route(async (req, res, next) => (req.profile?.is_admin ? next() : res.status(404).json({ error: 'Not found.' })));
// How many devices a user may have: their own limit, or the admin's default (1 unless changed). Admins: no limit.
async function deviceLimitOf(profile) {
  if (profile?.is_admin) return null;
  if (Number.isInteger(profile?.device_limit)) return profile.device_limit;
  return Number(await db.getSetting('default_device_limit', 1)) || 0;
}

app.get('/api/me', signedIn, route(async (req, res) => {
  const profile = await db.getProfile(req.user.id);
  // New account: the handle comes from the email (no "pick a handle" step).
  const handle = profile?.handle || (req.user.email ? (await db.autoHandle(req.user.id, req.user.email)).handle : null);
  res.json({ email: req.user.email, handle, isAdmin: profile?.is_admin === true,
    canAddDevices: profile?.can_add_devices !== false, deviceLimit: await deviceLimitOf(profile) });
}));

// DPDP Act / Play policy: users can delete their account and all its data.
app.delete('/api/me', signedIn, route(async (req, res) => {
  const ids = await db.deleteAccount(req.user.id);
  for (const id of ids) {
    cameraSockets.get(id)?.close(4401, 'account deleted');
    for (const v of viewersOf(id).values()) v.close(4404, 'account deleted');
    cameraInfo.delete(id); cameraState.delete(id);
  }
  console.log(`account deleted (${ids.length} devices)`);
  res.status(204).end();
}));

app.put('/api/me/handle', signedIn, route(async (req, res) => {
  const current = await db.getProfile(req.user.id);
  if (current?.handle) throw new db.UserError('Your handle is already set.', 409); // changing it would break camera links
  res.json(await db.setHandle(req.user.id, req.body?.handle));
}));

function withStatus(c, handle) {
  const last = cameraInfo.get(c.id);
  const phone = last && {
    battery: last.info.battery, charging: last.info.charging, tempC: last.info.tempC, network: last.info.network, at: last.at,
  };
  const pub = db.publicCamera(c, handle);
  return { ...pub, settings: { ...pub.settings, policy: undefined }, policy: policy.policyOf(c),
    online: cameraSockets.has(c.id), streaming: cameraState.get(c.id)?.streaming ?? null, phone: phone || null };
}

app.get('/api/cameras', signedIn, route(async (req, res) => {
  const [profile, cams, open] = await Promise.all([db.getProfile(req.user.id), db.listCameras(req.user.id), db.openAlertCounts(req.user.id)]);
  res.json(cams.map((c) => ({ ...withStatus(c, profile?.handle), openAlerts: open[c.id] || 0 })));
}));

app.post('/api/cameras', signedIn, limits.limit(limits.newCodePerUser, (req) => req.user.id), route(async (req, res) => {
  const profile = await db.getProfile(req.user.id);
  if (!profile?.handle) throw new db.UserError('Choose your handle first.', 409);
  if (!profile.is_admin) {
    if (profile.can_add_devices === false) throw new db.UserError(`Adding devices is paused for your account. Contact support: ${SUPPORT}.`, 403);
    const max = await deviceLimitOf(profile), have = (await db.listCameras(req.user.id)).length;
    if (have >= max) throw new db.UserError(`Your account can have ${max} device${max === 1 ? '' : 's'}. To add more, contact support: ${SUPPORT}.`, 403);
  }
  const cam = await db.createCamera(req.user.id, req.body || {});
  const pair = await db.newPairCode(req.user.id, cam.id);
  res.status(201).json({ ...withStatus(cam, profile.handle), pairCode: pair.code, expiresInSec: pair.expiresInSec });
}));

app.get('/api/cameras/by-path/:handle/:slug', signedIn, route(async (req, res) => {
  const cam = await db.getCameraByPath(req.user.id, req.params.handle, req.params.slug);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  res.json(withStatus(cam, req.params.handle.toLowerCase()));
}));

app.get('/api/cameras/:id', signedIn, route(async (req, res) => {
  const cam = await db.getOwnedCamera(req.user.id, req.params.id);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  res.json(withStatus(cam, (await db.getProfile(req.user.id))?.handle));
}));

app.patch('/api/cameras/:id', signedIn, route(async (req, res) => {
  const cam = await db.updateCamera(req.user.id, req.params.id, req.body || {});
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  db.forgetCamera(cam.id);
  send(cameraSockets.get(cam.id), configFor(cam)); // phone picks up the new name, persona and settings
  res.json(withStatus(cam, (await db.getProfile(req.user.id))?.handle));
}));

app.delete('/api/cameras/:id', signedIn, route(async (req, res) => {
  if (!(await db.deleteCamera(req.user.id, req.params.id))) return res.status(404).json({ error: 'Camera not found.' });
  db.forgetCamera(req.params.id);
  cameraInfo.delete(req.params.id);
  cameraSockets.get(req.params.id)?.close(4401, 'camera deleted');
  for (const v of viewersOf(req.params.id).values()) v.close(4404, 'camera deleted');
  res.status(204).end();
}));

// ---- watch policy + alerts ------------------------------------------------------
app.put('/api/cameras/:id/policy', signedIn, route(async (req, res) => {
  const cam = await db.getOwnedCamera(req.user.id, req.params.id);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  const others = (await db.listCameras(req.user.id)).map((c) => c.id).filter((id) => id !== cam.id);
  const updated = await db.setPolicy(req.user.id, cam.id, policy.cleanPolicy(req.body, cam.persona_type, others));
  send(cameraSockets.get(cam.id), configFor(updated)); // the phone starts/stops watching right away
  res.json(withStatus(updated, (await db.getProfile(req.user.id))?.handle));
}));

app.get('/api/alerts', signedIn, route(async (req, res) => {
  const cameraId = req.query.cameraId ? String(req.query.cameraId) : null;
  res.json(await db.listAlerts(req.user.id, cameraId));
}));

app.post('/api/alerts/:id/ack', signedIn, route(async (req, res) => {
  const a = await db.ackAlert(req.user.id, req.params.id);
  if (!a) return res.status(404).json({ error: 'Alert not found or already acknowledged.' });
  for (const v of ownersOf(a.camera_id)) send(v, { type: 'alert-ack', id: a.id });
  // Tell the person in the room that someone has seen it (policy: "message when acknowledged").
  const cam = await db.getCamera(a.camera_id);
  const msg = policy.policyOf(cam).actions.ackMessage;
  if (msg) send(cameraSockets.get(a.camera_id), { type: 'command', name: 'say', value: { text: msg }, from: 'server' });
  res.json(a);
}));

// Try the whole alert path (push, other phones) without waiting for a real event.
app.post('/api/cameras/:id/test-alert', signedIn, limits.limit(limits.testAlertPerUser, (req) => req.user.id, 'Too many test alerts. Wait a minute.'), route(async (req, res) => {
  const cam = await db.getOwnedCamera(req.user.id, req.params.id);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  res.json(await raiseAlert(cam.id, 'test', 'Test alert from the web app', { bypassCooldown: true }));
}));

app.post('/api/push/subscribe', signedIn, route(async (req, res) => {
  if (!pushReady) throw new db.UserError('Push notifications are not set up on this server yet.', 503);
  await db.savePushSubscription(req.user.id, req.body, req.get('user-agent'));
  res.status(204).end();
}));
app.delete('/api/push/subscribe', signedIn, route(async (req, res) => {
  await db.deletePushSubscription(req.user.id, req.body?.endpoint);
  res.status(204).end();
}));

// New code to pair (or re-pair) a phone with this camera.
app.post('/api/cameras/:id/pair-code', signedIn, limits.limit(limits.newCodePerUser, (req) => req.user.id), route(async (req, res) => {
  const pair = await db.newPairCode(req.user.id, req.params.id);
  if (!pair) return res.status(404).json({ error: 'Camera not found.' });
  res.json({ pairCode: pair.code, expiresInSec: pair.expiresInSec });
}));

// ---- pairing (the phone; no account needed, the code is the proof) ------------
app.post('/api/pair', limits.limit(limits.pairPerIp, limits.ipOf, 'Too many pairing attempts. Wait 10 minutes and try again.'), route(async (req, res) => {
  if (limits.pairFailsGlobal.hits.get('all')?.n > limits.pairFailsGlobal.max && limits.pairFailsGlobal.hits.get('all').reset > Date.now()) {
    return res.status(429).json({ error: 'Pairing is busy. Please try again in a few minutes.' });
  }
  const r = await db.redeemPairCode(req.body?.code, req.body?.fullControl === true);
  if (!r) { limits.pairFailsGlobal.hit('all'); return res.status(400).json({ error: 'Code is wrong or expired' }); }
  db.forgetCamera(r.cam.id);
  cameraInfo.delete(r.cam.id); // the old phone's battery/location must not show for the new one
  cameraSockets.get(r.cam.id)?.close(4401, 'paired to another phone'); // the old phone's token is now invalid
  const pub = db.publicCamera(r.cam);
  res.json({ cameraId: pub.cameraId, name: pub.name, persona: pub.persona, settings: pub.settings, fullControl: pub.fullControl, deviceToken: r.deviceToken });
}));

// ---- ICE servers ----------------------------------------------------------------
// The server asks Cloudflare for short-lived TURN credentials and hands them out, so the
// Cloudflare token never reaches a browser or phone. Only a camera's phone or its signed-in
// owner may ask, so strangers can't spend our relay bandwidth.
let turnCache = null; // { iceServers, expires }

async function cloudflareIce() {
  if (turnCache && turnCache.expires - Date.now() > 0.9 * TURN_TTL_SEC * 1000) return turnCache.iceServers;
  const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(CF_TURN_KEY_ID)}/credentials/generate-ice-servers`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${CF_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl: TURN_TTL_SEC }),
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`Cloudflare TURN ${r.status}`);
  const { iceServers } = await r.json();
  // Browsers block port 53, and trying it only slows ICE down (Cloudflare's own advice).
  const list = (Array.isArray(iceServers) ? iceServers : [iceServers]).map((s) => ({
    ...s, urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)),
  })).filter((s) => s.urls.length);
  turnCache = { iceServers: list, expires: Date.now() + TURN_TTL_SEC * 1000 };
  return list;
}

async function iceServers() {
  if (!CF_TURN_KEY_ID || !CF_TURN_API_TOKEN) return { iceServers: [{ urls: STUN_URLS }], relay: false };
  try {
    return { iceServers: await cloudflareIce(), relay: true };
  } catch (e) {
    console.error('TURN credentials failed:', e.message); // never log the token
    return { iceServers: [{ urls: STUN_URLS }], relay: false };
  }
}

app.get('/api/ice', route(async (req, res) => {
  const id = String(req.query.cameraId || '');
  const deviceToken = req.get('x-token'), shareToken = req.get('x-share');
  let ok = false;
  if (deviceToken) ok = db.checkDevice(await db.getCamera(id), deviceToken);
  else if (shareToken) {
    if (!limits.shareLookupPerIp.hit(limits.ipOf(req))) return res.status(429).end();
    ok = (await db.shareFromToken(shareToken))?.camera_id === id;
  }
  else {
    const user = await db.userFromToken(bearer(req));
    ok = !!user && !!(await db.getOwnedCamera(user.id, id));
  }
  if (!ok) return res.status(401).end();
  res.set('Cache-Control', 'no-store').json(await iceServers());
}));

app.get('/healthz', (_req, res) => res.send('ok'));
// Shows callers which address the rate limits see for them (their own IP only), to verify proxy headers.
app.get('/healthz/me', (req, res) => res.set('Cache-Control', 'no-store').json({
  ip: limits.ipOf(req), from: req.headers['cf-connecting-ip'] ? 'cf-connecting-ip' : req.headers['true-client-ip'] ? 'true-client-ip' : 'socket',
}));

// Deeper check for uptime monitors: is TURN usable, is the DB reachable? 503 if either is broken.
// Uses the cached TURN credentials, so polling it doesn't hit Cloudflare each time. No secrets or IDs.
app.get('/healthz/full', async (_req, res) => {
  let turn = 'off';
  if (CF_TURN_KEY_ID && CF_TURN_API_TOKEN) {
    try { turn = (await cloudflareIce()).some((s) => s.credential) ? 'ok' : 'no-relay-servers'; }
    catch (e) { turn = `error: ${e.message}`; }
  }
  let database = db.keyProblem ? `error: ${db.keyProblem}` : 'off'; // names the mix-up, never a key
  if (db.configured) {
    try { await db.getCamera('00000000-0000-0000-0000-000000000000', { fresh: true }); database = 'ok'; }
    catch (e) { database = `error: ${e.message}`; }
  }
  let viewers = 0;
  for (const m of viewerSockets.values()) viewers += m.size;
  const broken = turn.startsWith('error') || turn === 'no-relay-servers' || database.startsWith('error');
  res.set('Cache-Control', 'no-store');
  res.status(broken ? 503 : 200).json({
    status: broken ? 'error' : turn === 'ok' && database === 'ok' ? 'ok' : 'degraded',
    turn, database, push: pushReady ? 'on' : 'off',
    uptimeSec: Math.round(process.uptime()),
    camerasOnline: cameraSockets.size,
    viewersOnline: viewers,
    commit: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || undefined,
  });
});

// ---- admin (superuser only: profiles.is_admin, set in the database) ----
app.get('/api/admin/overview', signedIn, adminOnly, route(async (req, res) => {
  const rows = await db.adminUsers();
  const defaultLimit = Number(await db.getSetting('default_device_limit', 1)) || 0;
  const users = rows.map(({ user: u, profile: p, cameras }) => ({
    id: u.id, email: u.email, handle: p?.handle || null, createdAt: u.created_at, lastSignInAt: u.last_sign_in_at || null,
    provider: u.app_metadata?.provider || null, isAdmin: p?.is_admin === true, status: p?.status || 'active',
    canAddDevices: p?.can_add_devices !== false, deviceLimit: Number.isInteger(p?.device_limit) ? p.device_limit : null,
    devices: cameras.map((c) => ({ id: c.id, name: c.name, paired: !!c.paired_at, live: cameraSockets.has(c.id),
      streaming: cameraState.get(c.id)?.streaming === true, lastSeenAt: cameraSockets.has(c.id) ? new Date().toISOString() : c.last_seen_at, createdAt: c.created_at })),
  }));
  const devices = users.flatMap((u) => u.devices);
  res.set('Cache-Control', 'no-store').json({
    defaultDeviceLimit: defaultLimit,
    totals: { users: users.length, devices: devices.length, paired: devices.filter((d) => d.paired).length, live: devices.filter((d) => d.live).length,
      streaming: devices.filter((d) => d.streaming).length, viewers: [...viewerSockets.values()].reduce((n, m) => n + m.size, 0),
      paused: users.filter((u) => u.status === 'paused').length, blocked: users.filter((u) => u.status === 'blocked').length },
    users,
  });
}));
app.patch('/api/admin/users/:id', signedIn, adminOnly, route(async (req, res) => {
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(404).json({ error: 'User not found.' });
  const b = req.body || {};
  if (id === req.user.id && b.status && b.status !== 'active') return res.status(400).json({ error: "You can't pause or block yourself." });
  const p = await db.adminUpdateUser(id, { status: b.status, canAddDevices: b.canAddDevices, deviceLimit: b.deviceLimit });
  // Paused/blocked: cut off their open live views right away (their phones stay paired; share links stop working).
  if (p.status !== 'active') for (const m of viewerSockets.values()) for (const v of m.values()) if (v.ownerId === id) v.close(4401, 'account ' + p.status);
  res.json({ ok: true, status: p.status, canAddDevices: p.can_add_devices, deviceLimit: p.device_limit });
}));
app.put('/api/admin/settings', signedIn, adminOnly, route(async (req, res) => {
  const n = req.body?.defaultDeviceLimit;
  if (!(Number.isInteger(n) && n >= 0 && n <= 1000)) return res.status(400).json({ error: 'Default device limit: a whole number 0–1000.' });
  await db.setSetting('default_device_limit', n);
  res.json({ ok: true, defaultDeviceLimit: n });
}));
app.get('/api/admin/clicks', signedIn, adminOnly, route(async (req, res) => {
  const days = [1, 7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const pending = Object.entries(clickBuf[today()] || {}).map(([button, n]) => ({ button, n }));
  const top = await db.topClicks(days);
  for (const p of pending) { const t = top.find((x) => x.button === p.button); if (t) t.n += p.n; else top.push({ ...p }); }
  res.set('Cache-Control', 'no-store').json(top.sort((a, b) => b.n - a.n).slice(0, 50));
}));

// ---- monitoring (admin → Monitoring) ----
monitor.addProbe('database', 'Database (Supabase Postgres)', 60_000, () => db.pingDb());
monitor.addProbe('auth', 'Sign-in service (Supabase Auth)', 60_000, () => db.pingAuth());
monitor.addProbe('turn', 'TURN relay (Cloudflare)', 5 * 60_000, async () => {
  if (!CF_TURN_KEY_ID || !CF_TURN_API_TOKEN) return 'not configured: STUN only (some networks will fail)';
  const ice = await cloudflareIce(); if (!ice?.length) throw new Error('no ICE servers returned');
});
monitor.addProbe('push', 'Web push (VAPID)', 60_000, async () => { if (!pushReady) throw new Error('VAPID keys not set: alerts can\'t reach closed browsers'); });

// Browsers report what failed on their side (JS errors, live connections that wouldn't connect). Signed in or not.
app.post('/api/client-report', limits.limit(limits.reportPerIp), route(async (req, res) => {
  const b = req.body || {};
  const kinds = { 'js-error': 'browser', 'webrtc-failed': 'webrtc', 'ws-failed': 'ws', 'media-failed': 'browser' };
  if (!kinds[b.kind]) return res.status(204).end();
  const user = await db.userFromToken(bearer(req)).catch(() => null);
  monitor.failure({ userId: user?.id, who: user?.email || (b.guest ? 'guest (share link)' : 'signed-out visitor'), kind: kinds[b.kind],
    where: String(b.where || '').slice(0, 120), detail: String(b.detail || '').slice(0, 300) });
  res.status(204).end();
}));

app.get('/api/admin/monitor', signedIn, adminOnly, route(async (req, res) => {
  if (req.query.recheck === '1') await monitor.runProbes(true);
  const rows = await db.adminUsers();
  const emailOf = new Map(rows.map((r) => [r.user.id, r.user.email]));
  const versions = [...cameraInfo.values()].map((x) => x.info.app).filter(Boolean).sort();
  const latestApp = versions[versions.length - 1] || null;
  const phones = rows.flatMap((r) => r.cameras.map((c) => {
    const live = cameraSockets.has(c.id), ci = cameraInfo.get(c.id), i = live ? ci?.info : null;
    const issues = [];
    if (c.paired_at && !live) issues.push({ level: 'fail', text: `offline${c.last_seen_at ? ` since ${new Date(c.last_seen_at).toISOString()}` : ''}` });
    if (i) {
      if (i.tempC >= 42 || i.thermal >= 3) issues.push({ level: 'fail', text: `hot ${i.tempC}°C` });
      if (!i.charging && i.battery >= 0 && i.battery < 20) issues.push({ level: 'fail', text: `battery ${i.battery}% not charging` });
      else if (!i.charging) issues.push({ level: 'warn', text: 'not charging' });
      if (i.lowMemory) issues.push({ level: 'warn', text: 'phone low on memory' });
      if (i.peerFails > 0) issues.push({ level: 'warn', text: `${i.peerFails} viewer connection failure(s)` });
      if (i.wsDrops > 2) issues.push({ level: 'warn', text: `${i.wsDrops} reconnects since app start` });
      if (latestApp && i.app && i.app !== latestApp) issues.push({ level: 'warn', text: `old app ${i.app}` });
      if (Date.now() - ci.at > 3 * 60_000) issues.push({ level: 'warn', text: 'no status for 3+ min' });
    }
    if (!c.paired_at) issues.push({ level: 'info', text: 'not paired' });
    return { id: c.id, name: c.name, owner: emailOf.get(c.owner_id), live, streaming: cameraState.get(c.id)?.streaming === true,
      watching: cameraState.get(c.id)?.watching === true, viewers: viewersOf(c.id).size, lastSeenAt: live ? new Date().toISOString() : c.last_seen_at,
      info: i ? { battery: i.battery, charging: i.charging, tempC: i.tempC, thermal: i.thermal, pssMb: i.pssMb, availMb: i.availMb, network: i.network,
        wsDrops: i.wsDrops, peerFails: i.peerFails, app: i.app, device: i.device, uptimeMin: i.uptimeMin, at: ci.at } : null,
      status: issues.some((x) => x.level === 'fail') ? 'fail' : issues.some((x) => x.level === 'warn') ? 'warn' : c.paired_at ? 'ok' : 'idle', issues };
  }));
  const guests = [...viewerSockets.values()].reduce((n, m) => n + [...m.values()].filter((v) => v.share).length, 0);
  const viewers = [...viewerSockets.values()].reduce((n, m) => n + m.size, 0) - guests;
  res.set('Cache-Control', 'no-store').json({
    now: Date.now(), commit: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || null,
    process: monitor.processStats(),
    deps: Object.entries(monitor.deps).map(([name, d]) => ({ name, label: d.label, ok: d.ok, ms: d.ms, err: d.err, note: d.note, at: d.at,
      uptimePct: d.history.length ? Math.round((100 * d.history.filter((h) => h.ok).length) / d.history.length) : null, history: d.history.map((h) => (h.ok ? h.ms : -1)) })),
    ws: { live: { phones: cameraSockets.size, viewers, guests }, ...monitor.ws },
    push: { configured: pushReady, ...monitor.push },
    endpoints: monitor.endpoints(),
    phones: phones.sort((a, b) => ({ fail: 0, warn: 1, ok: 2, idle: 3 }[a.status] - { fail: 0, warn: 1, ok: 2, idle: 3 }[b.status])),
    failures: monitor.failures.slice(0, 150).map((f) => ({ ...f, who: f.who || (f.userId ? emailOf.get(f.userId) || f.userId : null) })),
  });
}));

// ---- anonymous button-click counts (no user, no device, no URL): batched by the browser, saved once a minute ----
const today = () => new Date().toISOString().slice(0, 10);
let clickBuf = {}; // day -> { button: n }
const BUTTON_RE = /^[a-z][a-z0-9:_-]{0,59}$/i;
app.post('/api/track', limits.limit(limits.trackPerIp), (req, res) => {
  const c = req.body?.clicks;
  if (c && typeof c === 'object') {
    const day = today(), b = (clickBuf[day] ||= {});
    for (const [k, v] of Object.entries(c).slice(0, 40)) if (BUTTON_RE.test(k) && Number.isInteger(v) && v > 0 && v <= 200) b[k] = (b[k] || 0) + v;
  }
  res.status(204).end();
});
setInterval(async () => {
  const buf = clickBuf; clickBuf = {};
  for (const [day, counts] of Object.entries(buf)) await db.trackClicks(day, counts).catch((e) => console.error('track:', e.message));
}, 60_000).unref();

// ---- share links: watch/listen/talk on one camera without an account, until the link expires ----
const SHARE_HOURS = [1, 6, 24, 72, 168, 720];
const shareOut = (r) => ({ id: r.id, label: r.label, createdAt: r.created_at, expiresAt: r.expires_at });
app.get('/api/cameras/:id/shares', signedIn, route(async (req, res) => {
  const cam = await db.getOwnedCamera(req.user.id, req.params.id);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  res.json((await db.listShares(req.user.id, cam.id)).map(shareOut));
}));
app.post('/api/cameras/:id/shares', signedIn, route(async (req, res) => {
  const cam = await db.getOwnedCamera(req.user.id, req.params.id);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  const hours = Number(req.body?.hours);
  if (!SHARE_HOURS.includes(hours)) return res.status(400).json({ error: 'Pick how long the link works.' });
  const label = typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 60) : '';
  if (!limits.shareCreatePerUser.hit(req.user.id)) return res.status(429).json({ error: 'Too many links in an hour. Please wait a bit.' });
  if ((await db.listShares(req.user.id, cam.id)).length >= 20) return res.status(400).json({ error: 'This device already has 20 active links. Revoke some first.' });
  const r = await db.createShare(cam, hours, label);
  res.status(201).json({ ...shareOut(r), url: `/s/${r.token}` });
}));
app.delete('/api/cameras/:id/shares/:shareId', signedIn, route(async (req, res) => {
  const r = await db.revokeShare(req.user.id, req.params.id, req.params.shareId);
  if (!r) return res.status(404).json({ error: 'Link not found or already revoked.' });
  for (const v of viewersOf(r.camera_id).values()) if (v.share?.id === r.id) v.close(4403, 'link revoked');
  res.json({ ok: true });
}));
// What a guest needs to open the link: the camera's name and picture rotation. Nothing about the owner.
app.get('/api/share/:token', route(async (req, res) => {
  if (!limits.shareLookupPerIp.hit(limits.ipOf(req))) return res.status(429).json({ error: 'Too many tries. Please wait a bit.' });
  const sh = await db.shareFromToken(req.params.token);
  let cam = sh && await db.getCamera(sh.camera_id);
  if (cam && ((await db.getProfileCached(cam.owner_id))?.status || 'active') !== 'active') cam = null; // owner paused/blocked
  if (!cam) return res.status(404).json({ error: 'This link has expired or was turned off.' });
  const pub = db.publicCamera(cam);
  res.set('Cache-Control', 'no-store').json({ cameraId: cam.id, name: pub.name, persona: { icon: pub.persona.icon }, rotation: pub.settings?.rotation || 0, expiresAt: sh.expires_at });
}));
app.get('/s/:token', (req, res, next) => (/^[A-Za-z0-9_-]{32}$/.test(req.params.token) ? res.set('Referrer-Policy', 'no-referrer').sendFile(path.join(WEB, 'index.html')) : next()));

// Privacy policy: a plain page (no sign-in, no JavaScript) — also the Play Store listing's privacy URL.
app.get('/privacy', (_req, res) => res.sendFile(path.join(WEB, 'privacy.html')));

// App pages: /login, /signup, /account, /<handle> (a user's home) and /<handle>/<slug> (a device) are the web app.
const appPage = (req, res, next) => (/^[a-z0-9][a-z0-9-]{2,29}$/i.test(req.params.handle) && !['api', 'ws', 'vendor', 'healthz'].includes(req.params.handle)
  ? res.sendFile(path.join(WEB, 'index.html')) : next());
app.get('/:handle', appPage);

// Camera pages: /<handle>/<slug> (live) and /<handle>/<slug>/alerts are the web app; it loads the camera after sign-in.
app.get(['/:handle/:slug', '/:handle/:slug/alerts'], (req, res, next) =>
  (/^[a-z0-9][a-z0-9-]{2,29}$/i.test(req.params.handle) && !['api', 'ws', 'vendor'].includes(req.params.handle) ? res.sendFile(path.join(WEB, 'index.html')) : next()));

// ---- signaling ------------------------------------------------------------------
// Camera: /ws?role=camera&cameraId=…&token=<deviceToken>
// Viewer: /ws?role=viewer&cameraId=…, then its first message is {type:'auth', token:<Supabase access token>}
//         (kept out of the URL so it never lands in proxy logs).
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });
const cameraSockets = new Map(); // cameraId -> ws
const viewerSockets = new Map(); // cameraId -> Map(viewerId -> ws)

const send = (ws, msg) => ws && ws.readyState === 1 && ws.send(JSON.stringify(msg));
const viewersOf = (id) => viewerSockets.get(id) || new Map();
// Guests (share links) only get what the player needs: no battery, location, alerts, reminders or settings.
const ownersOf = (id) => [...viewersOf(id).values()].filter((v) => !v.share);
const guestState = (s) => s && { streaming: s.streaming, fullControl: s.fullControl, facing: s.facing, hotStop: s.hotStop, watchPaused: s.watchPaused };
const stateFor = (v, s) => (v.share ? guestState(s) : s);
const parse = (raw) => { try { return JSON.parse(raw); } catch { return null; } };

wss.on('connection', async (ws, req) => {
  const ip = limits.clientIp(req.headers, req.socket.remoteAddress);
  if (!limits.wsPerIp.hit(ip)) { monitor.wsAuthFailed('too many connections'); return ws.close(4429, 'too many connections'); }
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('error', () => {});
  const url = new URL(req.url, 'http://x');
  const role = url.searchParams.get('role');
  const cameraId = url.searchParams.get('cameraId') || '';
  try {
    if (!db.configured) return ws.close(1013, 'accounts not configured');
    if (role === 'camera') {
      const cam = await db.getCamera(cameraId, { fresh: true });
      if (!db.checkDevice(cam, url.searchParams.get('token'))) { monitor.wsAuthFailed('phone: bad device token'); return ws.close(4401, 'unauthorized'); }
      if (ws.readyState === 1) onCamera(ws, cameraId);
    } else if (role === 'viewer') {
      const msg = await firstMessage(ws, 10_000);
      if (msg?.type === 'auth' && msg.share) { // a guest with a share link
        const sh = await db.shareFromToken(msg.share);
        if (!sh || sh.camera_id !== cameraId) { monitor.wsAuthFailed('guest: link expired/invalid'); return ws.close(4403, 'link expired'); }
        const ownerCam = await db.getCamera(cameraId);
        if (!ownerCam || ((await db.getProfileCached(ownerCam.owner_id))?.status || 'active') !== 'active') return ws.close(4403, 'link expired');
        ws.share = { id: sh.id };
        // Cut the guest off when the link runs out (timers cap at ~24 days; the link is re-checked on reconnect).
        const left = new Date(sh.expires_at) - Date.now();
        const t = setTimeout(() => ws.close(4403, 'link expired'), Math.min(left, 2 ** 31 - 1));
        ws.once('close', () => clearTimeout(t));
        if (ws.readyState === 1) onViewer(ws, cameraId);
        return;
      }
      const user = msg?.type === 'auth' ? await db.userFromToken(msg.token) : null;
      if (!user || !(await db.getOwnedCamera(user.id, cameraId))) { monitor.wsAuthFailed('viewer: not signed in / not owner'); return ws.close(4401, 'unauthorized'); }
      const prof = await db.getProfileCached(user.id);
      if (prof && prof.status !== 'active') { monitor.wsAuthFailed('viewer: account ' + prof.status); return ws.close(4401, 'account ' + prof.status); }
      ws.ownerId = user.id;
      if (ws.readyState === 1) onViewer(ws, cameraId);
    } else ws.close(4400, 'bad role');
  } catch (e) {
    console.error('ws auth failed:', e.message);
    monitor.failure({ kind: 'ws', where: `/ws ${role}`, detail: e.message });
    ws.close(1011, 'server error');
  }
});

function firstMessage(ws, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => { ws.off('message', on); resolve(null); }, ms);
    const on = (raw) => { clearTimeout(t); resolve(parse(raw)); };
    ws.once('message', on);
    ws.once('close', () => { clearTimeout(t); resolve(null); });
  });
}

// Spoken language for messages/reminders: a BCP-47 code like 'hi' or 'en-IN' (the phone's text-to-speech voice).
const isLang = (l) => l === undefined || (typeof l === 'string' && /^[a-z]{2,3}(-[A-Z]{2})?$/.test(l));

// Remote control (BRIEF §2): commands the web may send when the phone allowed full control.
// value checks keep junk away from the phone; the phone checks consent again before obeying.
const COMMANDS = {
  camera:  (v) => typeof v === 'boolean',              // on / off
  flip:    (v) => v === undefined || v === null,
  torch:   (v) => typeof v === 'boolean',              // back light (LED) / night light
  frontLight: (v) => typeof v === 'boolean',           // front LED, or the screen as a light
  ring:    (v) => typeof v === 'boolean',              // start / stop a loud ring
  vibrate: (v) => v === undefined || v === null,
  locate:  (v) => v === undefined || v === null,       // take a fresh location fix now (sent back as camera-info)
  volume:  (v) => Number.isInteger(v) && v >= 0 && v <= 100, // talk-back loudness, %
  quality: (v) => v === '480p' || v === '720p',
  zoom:    (v) => typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 20, // camera zoom, 1 = full view
  // Reminder on the phone at its local time: {time:'HH:MM', label?: text, daily?, mode?: 'speak'|'ring'}; remove by id.
  'alarm-add': (v) => !!v && typeof v === 'object' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.time)
    && (v.label === undefined || (typeof v.label === 'string' && v.label.length <= 200))
    && (v.daily === undefined || typeof v.daily === 'boolean')
    && (v.mode === undefined || v.mode === 'speak' || v.mode === 'ring') && isLang(v.lang),
  // Show and read a message on the phone now.
  say: (v) => !!v && typeof v === 'object' && typeof v.text === 'string' && v.text.trim().length > 0 && v.text.length <= 200 && isLang(v.lang),
  'alarm-remove': (v) => typeof v === 'string' && /^[a-z0-9-]{1,40}$/i.test(v),
};
const alarmsKey = new Map(); // cameraId -> last reminders list seen (to save the backup only on change)
const cameraState = new Map(); // cameraId -> last {streaming, torch, ...} reported by the phone
// Latest phone status (battery, temp, network, location) — memory only, never written to the DB.
const cameraInfo = new Map(); // cameraId -> { info, at }

const configFor = (cam) => ({ type: 'config', name: cam.name, persona: db.publicCamera(cam).persona,
  settings: { ...cam.settings, policy: undefined }, policy: policy.policyOf(cam), fullControl: cam.full_control });

// An alert from a phone's on-device watching: store it (metadata only) and carry out the camera's policy.
const lastAlert = new Map(); // `${cameraId}:${kind}` -> time (server-side flood guard; the phone has its own cooldown)
async function raiseAlert(cameraId, kind, message, { bypassCooldown = false } = {}) {
  const key = `${cameraId}:${kind}`;
  if (!bypassCooldown && Date.now() - (lastAlert.get(key) || 0) < 20_000) return null;
  lastAlert.set(key, Date.now());
  const cam = await db.getCamera(cameraId);
  if (!cam) return null;
  const alert = await db.addAlert(cam, kind, message);
  const p = policy.policyOf(cam);
  for (const v of ownersOf(cameraId)) send(v, { type: 'alert', alert });
  const title = `${db.PERSONAS[cam.persona_type]?.icon || '📷'} ${cam.name}`;
  // Actions: push to the owner's devices, and speak/ring on the owner's other vhmon phones.
  if (p.actions.notify) pushToUser(cam.owner_id, { title, body: message, url: `${await cameraUrl(cam)}/alerts`, tag: alert.id, alertId: alert.id }).catch(() => {});
  for (const o of p.actions.otherPhones) {
    const phone = cameraSockets.get(o.cameraId);
    const target = phone && (await db.getCamera(o.cameraId));
    if (!target || target.owner_id !== cam.owner_id) continue;
    send(phone, o.do === 'ring'
      ? { type: 'command', name: 'ring', value: true, from: 'server' }
      : { type: 'command', name: 'say', value: { text: `${cam.name}: ${message}` }, from: 'server' });
  }
  console.log(`alert ${kind} on ${cameraId.slice(0, 8)}`);
  return alert;
}

async function cameraUrl(cam) {
  const handle = (await db.getProfile(cam.owner_id))?.handle;
  return handle ? `/${handle}/${cam.slug}` : '/';
}

async function pushToUser(userId, payload) {
  if (!pushReady) return;
  const subs = await db.pushSubscriptionsOf(userId);
  await Promise.all(subs.map((s) => webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
    JSON.stringify(payload), { TTL: 3600, urgency: 'high' }).then(() => { monitor.push.sent++; }).catch((e) => {
    if (e.statusCode === 404 || e.statusCode === 410) { monitor.push.gone++; db.dropPushEndpoint(s.endpoint); } // browser unsubscribed
    else {
      monitor.push.failed++;
      console.error('push failed:', e.statusCode || e.message);
      monitor.failure({ userId, kind: 'push', where: 'web push', detail: `${e.statusCode || ''} ${e.body || e.message || ''}`.trim() });
    }
  })));
}

async function onCamera(ws, cameraId) {
  monitor.wsOpened('camera');
  ws.on('close', (code) => monitor.wsClosed('camera', code));
  const old = cameraSockets.get(cameraId);
  if (old) old.close(4409, 'replaced');
  cameraSockets.set(cameraId, ws);
  db.touchCamera(cameraId).catch(() => {}); // "last connected" for the admin page
  cameraState.delete(cameraId); // until the phone reports, viewers treat an online camera as streaming (older apps)
  // Current name, persona, settings and consent, so the phone stays in sync with the account.
  db.getCamera(cameraId, { fresh: true }).then((cam) => cam && send(ws, configFor(cam))).catch(() => {});
  // Tell the camera who is already waiting, and tell viewers the camera is up.
  for (const [viewerId, v] of viewersOf(cameraId)) {
    send(v, { type: 'camera-status', online: true, state: null });
    send(ws, { type: 'viewer-joined', viewerId });
  }
  ws.on('message', async (raw) => {
    const msg = parse(raw);
    if (!msg) return;
    if (msg.type === 'signal' && msg.to) send(viewersOf(cameraId).get(msg.to), { type: 'signal', data: msg.data });
    else if (msg.type === 'alert' && policy.ALERT_KINDS.includes(msg.kind) && msg.kind !== 'test') {
      raiseAlert(cameraId, msg.kind, String(msg.message || msg.kind).slice(0, 200)).catch((e) => console.error('alert:', e.message));
    }
    else if (msg.type === 'status' && msg.info && typeof msg.info === 'object') {
      const prev = cameraInfo.get(cameraId)?.info;
      if (prev && Number(msg.info.peerFails) > Number(prev.peerFails)) {
        db.getCamera(cameraId).then((c) => monitor.failure({ userId: c?.owner_id, kind: 'webrtc', where: `phone "${c?.name || cameraId}"`,
          detail: `${msg.info.peerFails - prev.peerFails} viewer connection(s) failed on the phone (network/TURN)` })).catch(() => {});
      }
      cameraInfo.set(cameraId, { info: msg.info, at: Date.now() });
      for (const v of ownersOf(cameraId)) send(v, { type: 'camera-info', info: msg.info, at: Date.now() });
    }
    else if (msg.type === 'state' && msg.state && typeof msg.state === 'object') {
      const state = pickState(msg.state);
      cameraState.set(cameraId, state);
      // Back up the reminders (only when they change), for a reinstalled phone to restore.
      const alarms = state.alarms.map(({ next, ...a }) => a), ak = JSON.stringify(alarms);
      if (alarmsKey.get(cameraId) !== ak) {
        const cam0 = await db.getCamera(cameraId).catch(() => null);
        const saved = JSON.stringify(cam0?.settings?.alarmsBackup || []);
        alarmsKey.set(cameraId, ak);
        if (saved !== ak && state.canAlarm && state.alarmsReady) db.saveAlarmsBackup(cameraId, alarms).catch((e) => console.error('alarms backup:', e.message));
      }
      for (const v of viewersOf(cameraId).values()) send(v, { type: 'camera-state', state: stateFor(v, state) });
      // The phone is the source of truth for consent: keep the account in step with its switch.
      const cam = await db.getCamera(cameraId).catch(() => null);
      if (cam && cam.full_control !== state.fullControl) {
        await db.setFullControl(cameraId, state.fullControl).catch((e) => console.error('setFullControl:', e.message));
      }
    }
  });
  ws.on('close', () => {
    if (cameraSockets.get(cameraId) !== ws) return;
    cameraSockets.delete(cameraId);
    db.touchCamera(cameraId).catch(() => {});
    cameraState.delete(cameraId);
    for (const v of viewersOf(cameraId).values()) send(v, { type: 'camera-status', online: false, state: null });
  });
}

// Only known, simple fields are passed on to viewers.
function pickState(s) {
  const b = (x) => x === true;
  return {
    streaming: b(s.streaming), fullControl: b(s.fullControl), torch: b(s.torch), ringing: b(s.ringing),
    frontLight: b(s.frontLight), frontLed: b(s.frontLed),
    // What the lights really do (phone-reported); null from older vhmon that doesn't say.
    backLit: typeof s.backLit === 'boolean' ? s.backLit : null, frontLit: typeof s.frontLit === 'boolean' ? s.frontLit : null,
    // Phone limits it has learned: can that LED light while the other side's camera streams? (null = not known yet)
    backWithFrontCam: typeof s.backWithFrontCam === 'boolean' ? s.backWithFrontCam : null,
    frontWithBackCam: typeof s.frontWithBackCam === 'boolean' ? s.frontWithBackCam : null,
    openSide: s.openSide === 'back' || s.openSide === 'front' ? s.openSide : null,
    lightActual: typeof s.lightActual === 'boolean' ? s.lightActual : null,
    lightError: typeof s.lightError === 'string' ? s.lightError.slice(0, 160) : null,
    hasTorch: b(s.hasTorch), facing: s.facing === 'front' ? 'front' : 'back',
    volume: Number.isInteger(s.volume) ? Math.max(0, Math.min(100, s.volume)) : null,
    quality: s.quality === '720p' ? '720p' : '480p',
    zoom: Number.isFinite(s.zoom) ? Math.max(1, Math.min(20, s.zoom)) : 1,
    maxZoom: Number.isFinite(s.maxZoom) ? Math.max(1, Math.min(20, s.maxZoom)) : 1,
    startedBy: s.startedBy === 'remote' ? 'remote' : s.startedBy === 'phone' ? 'phone' : null,
    alarms: Array.isArray(s.alarms) ? s.alarms.slice(0, 20).filter((a) => a && typeof a.id === 'string').map((a) => ({
      id: String(a.id).slice(0, 40), time: /^\d{2}:\d{2}$/.test(a.time) ? a.time : '??:??',
      label: typeof a.label === 'string' ? a.label.slice(0, 200) : '', daily: a.daily === true, mode: a.mode === 'ring' ? 'ring' : 'speak',
      lang: isLang(a.lang) && a.lang ? a.lang : null,
      next: Number.isFinite(a.next) ? a.next : null,
    })) : [],
    canAlarm: s.canAlarm !== false,
    alarmsReady: s.alarmsReady !== false, // false = a fresh install that hasn't restored its reminders yet
    tz: typeof s.tz === 'string' ? s.tz.slice(0, 64) : null,
    watching: b(s.watching), watchPaused: b(s.watchPaused), hotStop: b(s.hotStop), helpButton: b(s.helpButton),
    voices: Array.isArray(s.voices) ? s.voices.filter((l) => typeof l === 'string' && isLang(l)).slice(0, 30) : null,
  };
}

function onViewer(ws, cameraId) {
  const viewerId = crypto.randomUUID();
  const role = ws.share ? 'guest' : 'viewer';
  monitor.wsOpened(role);
  ws.on('close', (code) => monitor.wsClosed(role, code));
  if (!viewerSockets.has(cameraId)) viewerSockets.set(cameraId, new Map());
  viewerSockets.get(cameraId).set(viewerId, ws);
  send(ws, { type: 'hello', viewerId, online: cameraSockets.has(cameraId), state: stateFor(ws, cameraState.get(cameraId) || null) });
  const last = cameraInfo.get(cameraId);
  if (last && !ws.share) send(ws, { type: 'camera-info', info: last.info, at: last.at });
  send(cameraSockets.get(cameraId), { type: 'viewer-joined', viewerId });
  ws.on('message', async (raw) => {
    const msg = parse(raw);
    if (msg?.type === 'signal') send(cameraSockets.get(cameraId), { type: 'signal', from: viewerId, data: msg.data });
    else if (msg?.type === 'command') {
      const fail = (error) => send(ws, { type: 'command-error', name: msg.name, error });
      if (!Object.hasOwn(COMMANDS, msg.name) || !COMMANDS[msg.name](msg.value)) return fail('Unknown command.');
      if (ws.share && !(msg.name === 'camera' && msg.value === true)) return fail('A share link can only turn the camera on.');
      const phone = cameraSockets.get(cameraId);
      if (!phone) return fail('The camera phone is offline.');
      const cam = await db.getCamera(cameraId).catch(() => null);
      const allowed = cam?.full_control && cameraState.get(cameraId)?.fullControl !== false;
      if (!allowed) return fail('Remote control is turned off on the camera phone.');
      send(phone, { type: 'command', name: msg.name, value: msg.value ?? null, from: viewerId });
    }
  });
  ws.on('close', () => {
    const m = viewersOf(cameraId);
    m.delete(viewerId);
    if (!m.size) viewerSockets.delete(cameraId);
    send(cameraSockets.get(cameraId), { type: 'viewer-left', viewerId });
  });
}

// Drop sockets that stopped answering (phone lost network, laptop slept).
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 15000);

server.listen(PORT, () => console.log(`vhmon server on http://localhost:${PORT} (TURN: ${CF_TURN_KEY_ID && CF_TURN_API_TOKEN ? 'Cloudflare' : 'off, STUN only'}; accounts: ${db.configured ? 'Supabase' : 'NOT CONFIGURED'}; push: ${pushReady ? 'on' : 'off'})`));
