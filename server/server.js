// Phase 1 signaling + pairing server for the old-phone monitor.
// Media never passes through here: it only relays WebRTC offers/answers/ICE as JSON.
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');
const store = require('./store');

const PORT = Number(process.env.PORT || 8080);
// Cloudflare TURN: set these on the host only (Render dashboard). Never commit them.
const CF_TURN_KEY_ID = process.env.CF_TURN_KEY_ID || '';
const CF_TURN_API_TOKEN = process.env.CF_TURN_API_TOKEN || '';
const TURN_TTL_SEC = Number(process.env.TURN_TTL_SEC || 24 * 3600);
const STUN_URLS = (process.env.STUN_URLS || 'stun:stun.l.google.com:19302').split(',').filter(Boolean);
const PAIR_CODE_TTL_MS = 10 * 60 * 1000;

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'web')));

// ---- Pairing -------------------------------------------------------------
// Viewer creates a camera slot and gets a 6-digit code; the phone redeems it.
// Phase 2 replaces ownerToken with real accounts.
const pairCodes = new Map(); // code -> { cameraId, expires }

app.post('/api/cameras', (req, res) => {
  const name = String(req.body?.name || 'Camera').slice(0, 60);
  const { camera, ownerToken } = store.createCamera(name);
  let code;
  do code = String(crypto.randomInt(0, 1e6)).padStart(6, '0'); while (pairCodes.has(code));
  pairCodes.set(code, { cameraId: camera.id, expires: Date.now() + PAIR_CODE_TTL_MS });
  res.json({ cameraId: camera.id, name: camera.name, ownerToken, pairCode: code, expiresInSec: PAIR_CODE_TTL_MS / 1000 });
});

app.post('/api/pair', (req, res) => {
  const code = String(req.body?.code || '');
  const entry = pairCodes.get(code);
  if (!entry || entry.expires < Date.now()) {
    pairCodes.delete(code);
    return res.status(400).json({ error: 'Code is wrong or expired' });
  }
  pairCodes.delete(code); // single use
  const deviceToken = store.issueDeviceToken(entry.cameraId);
  const camera = store.getCamera(entry.cameraId);
  res.json({ cameraId: camera.id, name: camera.name, deviceToken });
});

app.get('/api/cameras/:id', (req, res) => {
  const cam = store.getCamera(req.params.id);
  if (!cam || !store.checkOwner(cam.id, req.get('x-owner-token'))) return res.status(404).end();
  res.json({ cameraId: cam.id, name: cam.name, paired: !!cam.deviceTokenHash, online: cameraSockets.has(cam.id) });
});

// ---- ICE servers ---------------------------------------------------------
// The server asks Cloudflare for short-lived TURN credentials and hands them out, so the
// Cloudflare token never reaches a browser or phone. Only paired cameras and their owners
// may ask, so strangers can't spend our relay bandwidth.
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

app.get('/api/ice', async (req, res) => {
  const id = String(req.query.cameraId || '');
  const t = req.get('x-token');
  if (!store.getCamera(id) || !(store.checkOwner(id, t) || store.checkDevice(id, t))) return res.status(401).end();
  res.set('Cache-Control', 'no-store');
  if (!CF_TURN_KEY_ID || !CF_TURN_API_TOKEN) return res.json({ iceServers: [{ urls: STUN_URLS }], relay: false });
  try {
    res.json({ iceServers: await cloudflareIce(), relay: true });
  } catch (e) {
    console.error('TURN credentials failed:', e.message); // never log the token
    res.json({ iceServers: [{ urls: STUN_URLS }], relay: false });
  }
});

app.get('/healthz', (_req, res) => res.send('ok'));

// Deeper check for uptime monitors: is TURN usable? 503 if TURN is configured but failing.
// Uses the cached credentials, so polling it doesn't hit Cloudflare each time. No secrets or IDs.
app.get('/healthz/full', async (_req, res) => {
  let turn = 'off';
  if (CF_TURN_KEY_ID && CF_TURN_API_TOKEN) {
    try { turn = (await cloudflareIce()).some((s) => s.credential) ? 'ok' : 'no-relay-servers'; }
    catch (e) { turn = `error: ${e.message}`; }
  }
  let viewers = 0;
  for (const m of viewerSockets.values()) viewers += m.size;
  res.set('Cache-Control', 'no-store');
  res.status(turn === 'ok' || turn === 'off' ? 200 : 503).json({
    status: turn === 'ok' ? 'ok' : turn === 'off' ? 'degraded' : 'error',
    turn,
    uptimeSec: Math.round(process.uptime()),
    camerasOnline: cameraSockets.size,
    viewersOnline: viewers,
    commit: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || undefined,
  });
});

// ---- Signaling -----------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const cameraSockets = new Map(); // cameraId -> ws
const viewerSockets = new Map(); // cameraId -> Map(viewerId -> ws)

const send = (ws, msg) => ws && ws.readyState === 1 && ws.send(JSON.stringify(msg));
const viewersOf = (id) => viewerSockets.get(id) || new Map();

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const role = url.searchParams.get('role');
  const cameraId = url.searchParams.get('cameraId');
  const token = url.searchParams.get('token');
  const cam = cameraId && store.getCamera(cameraId);

  const ok = cam && (role === 'camera' ? store.checkDevice(cameraId, token)
                   : role === 'viewer' ? store.checkOwner(cameraId, token) : false);
  if (!ok) return ws.close(4401, 'unauthorized');

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  if (role === 'camera') {
    const old = cameraSockets.get(cameraId);
    if (old) old.close(4409, 'replaced');
    cameraSockets.set(cameraId, ws);
    // Tell the camera who is already waiting, and tell viewers the camera is up.
    for (const [viewerId, v] of viewersOf(cameraId)) {
      send(v, { type: 'camera-status', online: true });
      send(ws, { type: 'viewer-joined', viewerId });
    }
    ws.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw); } catch { return; }
      if (msg.type === 'signal' && msg.to) send(viewersOf(cameraId).get(msg.to), { type: 'signal', data: msg.data });
      else if (msg.type === 'status') for (const v of viewersOf(cameraId).values()) send(v, { type: 'camera-info', info: msg.info });
    });
    ws.on('close', () => {
      if (cameraSockets.get(cameraId) !== ws) return;
      cameraSockets.delete(cameraId);
      for (const v of viewersOf(cameraId).values()) send(v, { type: 'camera-status', online: false });
    });
  } else {
    const viewerId = crypto.randomUUID();
    if (!viewerSockets.has(cameraId)) viewerSockets.set(cameraId, new Map());
    viewerSockets.get(cameraId).set(viewerId, ws);
    send(ws, { type: 'hello', viewerId, online: cameraSockets.has(cameraId) });
    send(cameraSockets.get(cameraId), { type: 'viewer-joined', viewerId });
    ws.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw); } catch { return; }
      if (msg.type === 'signal') send(cameraSockets.get(cameraId), { type: 'signal', from: viewerId, data: msg.data });
    });
    ws.on('close', () => {
      viewersOf(cameraId).delete(viewerId);
      send(cameraSockets.get(cameraId), { type: 'viewer-left', viewerId });
    });
  }
});

// Drop sockets that stopped answering (phone lost network, laptop slept).
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 15000);

setInterval(() => { const now = Date.now(); for (const [c, e] of pairCodes) if (e.expires < now) pairCodes.delete(c); }, 60000);

server.listen(PORT, () => console.log(`monitor server on http://localhost:${PORT} (TURN: ${CF_TURN_KEY_ID && CF_TURN_API_TOKEN ? 'Cloudflare' : 'off, STUN only'})`));
