// Phase 1 signaling + pairing server for the old-phone monitor.
// Media never passes through here: it only relays WebRTC offers/answers/ICE as JSON.
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');
const store = require('./store');

const PORT = Number(process.env.PORT || 8080);
const TURN_URLS = (process.env.TURN_URLS || '').split(',').filter(Boolean); // e.g. turn:turn.example.com:3478?transport=udp
const TURN_SECRET = process.env.TURN_SECRET || ''; // coturn static-auth-secret (REST API mode)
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
// coturn "use-auth-secret": username = expiry:label, password = base64(HMAC-SHA1(secret, username)).
app.get('/api/ice', (_req, res) => {
  const iceServers = [{ urls: STUN_URLS }];
  if (TURN_URLS.length && TURN_SECRET) {
    const username = `${Math.floor(Date.now() / 1000) + 12 * 3600}:monitor`;
    const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64');
    iceServers.push({ urls: TURN_URLS, username, credential });
  }
  res.json({ iceServers });
});

app.get('/healthz', (_req, res) => res.send('ok'));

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

server.listen(PORT, () => console.log(`monitor server on http://localhost:${PORT}`));
