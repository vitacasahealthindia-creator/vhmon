// Browser test camera: does what vhmon (the Android app) will do (pair, stream, play talk-back).
const $ = (id) => document.getElementById(id);
const wsUrl = (q) => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?${new URLSearchParams(q)}`;
const MAX_VIDEO_BPS = 600_000; // keeps relayed (TURN) sessions cheap on mobile data

let device = JSON.parse(localStorage.getItem('device') || 'null');
let localStream, ws, facing = 'environment', wsRetry = 0;
const peers = new Map(); // viewerId -> { pc, audio }

function setState(t, cls = '') { $('state').textContent = t; $('state').className = `pill ${cls}`; }
function showPaired() {
  $('pairForm').hidden = !!device; $('paired').hidden = !device;
  if (device) { $('camName').textContent = device.name; setState('Paired'); }
}

$('pairForm').onsubmit = async (e) => {
  e.preventDefault();
  const r = await fetch('/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: $('code').value }) });
  const j = await r.json();
  if (!r.ok) return alert(j.error);
  device = j; localStorage.setItem('device', JSON.stringify(j));
  showPaired();
};
$('unpairBtn').onclick = () => { localStorage.removeItem('device'); location.reload(); };

async function getMedia() {
  localStream?.getTracks().forEach((t) => t.stop());
  localStream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: facing, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15, max: 20 } },
    audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true }, // keep quiet sounds (breathing, whimper)
  });
  $('preview').srcObject = localStream;
}

$('startBtn').onclick = async () => {
  await getMedia();
  navigator.wakeLock?.request('screen').catch(() => {});
  $('startBtn').disabled = true;
  connectWs();
};

$('flipBtn').onclick = async () => {
  facing = facing === 'environment' ? 'user' : 'environment';
  if (!localStream) return;
  await getMedia();
  const [v] = localStream.getVideoTracks(), [a] = localStream.getAudioTracks();
  for (const { pc } of peers.values()) for (const s of pc.getSenders()) {
    if (s.track?.kind === 'video') s.replaceTrack(v); else if (s.track?.kind === 'audio') s.replaceTrack(a);
  }
};

function connectWs() {
  ws = new WebSocket(wsUrl({ role: 'camera', cameraId: device.cameraId, token: device.deviceToken }));
  ws.onopen = () => {
    wsRetry = 0; setState('Online', 'ok');
    // This test page only streams while open; it has no remote control (vhmon does).
    ws.send(JSON.stringify({ type: 'state', state: { streaming: true, fullControl: false, hasTorch: false, facing: facing === 'user' ? 'front' : 'back', quality: '480p', startedBy: 'phone' } }));
  };
  ws.onmessage = async (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'viewer-left') dropPeer(msg.viewerId);
    else if (msg.type === 'signal') await onSignal(msg.from, msg.data);
  };
  ws.onclose = (ev) => {
    for (const id of [...peers.keys()]) dropPeer(id);
    if (ev.code === 4401) return setState('Pairing revoked', 'bad');
    if (ev.code === 4409) return setState('Opened elsewhere', 'bad');
    setState('Reconnecting…');
    setTimeout(connectWs, Math.min(1000 * 2 ** wsRetry++, 15000));
  };
}

async function onSignal(viewerId, d) {
  if (d.sdp?.type === 'offer') {
    dropPeer(viewerId); // a new offer means the viewer rebuilt its connection
    const { iceServers } = await fetch(`/api/ice?cameraId=${device.cameraId}`, { headers: { 'x-token': device.deviceToken } }).then((r) => r.json());
    const pc = new RTCPeerConnection({ iceServers });
    const audio = new Audio(); audio.autoplay = true;
    peers.set(viewerId, { pc, audio });
    pc.onicecandidate = (e) => e.candidate && ws.send(JSON.stringify({ type: 'signal', to: viewerId, data: { candidate: e.candidate } }));
    pc.ontrack = (e) => { if (e.track.kind === 'audio') { audio.srcObject = new MediaStream([e.track]); audio.play().catch(() => {}); } };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') chime();
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') dropPeer(viewerId, pc);
      updateViewers();
    };
    await pc.setRemoteDescription(d.sdp);
    for (const t of localStream.getTracks()) pc.addTrack(t, localStream); // reuses the offer's transceivers
    await pc.setLocalDescription(await pc.createAnswer());
    ws.send(JSON.stringify({ type: 'signal', to: viewerId, data: { sdp: pc.localDescription } }));
    const vs = pc.getSenders().find((s) => s.track?.kind === 'video');
    if (vs) { const p = vs.getParameters(); p.encodings = p.encodings?.length ? p.encodings : [{}]; p.encodings[0].maxBitrate = MAX_VIDEO_BPS; vs.setParameters(p).catch(() => {}); }
  } else if (d.candidate) {
    await peers.get(viewerId)?.pc.addIceCandidate(d.candidate).catch(() => {});
  }
}

function dropPeer(id, only) {
  const p = peers.get(id);
  if (!p || (only && p.pc !== only)) return;
  p.pc.close(); p.audio.srcObject = null; peers.delete(id);
  updateViewers();
}

function updateViewers() {
  const n = [...peers.values()].filter((p) => p.pc.connectionState === 'connected').length;
  $('viewers').textContent = n ? `🔴 ${n} watching` : '0 watching';
}

// Audible cue so people in the room know someone started watching (privacy).
function chime() {
  try {
    const ctx = new AudioContext(), o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = 880; g.gain.setValueAtTime(0.15, ctx.currentTime); g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.4);
    o.connect(g).connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.4);
  } catch { /* no audio */ }
}

showPaired();
