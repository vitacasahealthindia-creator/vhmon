// Viewer web app: camera list, pairing, live view, talk-back, local recording.
const $ = (id) => document.getElementById(id);
const store = {
  list: () => JSON.parse(localStorage.getItem('cameras') || '[]'),
  save: (l) => localStorage.setItem('cameras', JSON.stringify(l)),
};
const wsUrl = (q) => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?${new URLSearchParams(q)}`;

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');

// ---------- Camera list ----------
function renderList() {
  const cams = store.list();
  $('emptyMsg').hidden = cams.length > 0;
  $('camList').replaceChildren(...cams.map((c) => {
    const li = document.createElement('li');
    li.innerHTML = '<div><b></b><span>checking…</span></div>';
    li.querySelector('b').textContent = c.name;
    const status = li.querySelector('span');
    const btn = document.createElement('button');
    btn.textContent = 'Watch';
    btn.onclick = () => openLive(c);
    li.append(btn);
    fetch(`/api/cameras/${c.cameraId}`, { headers: { 'x-owner-token': c.ownerToken } })
      .then((r) => (r.ok ? r.json() : null))
      .then((s) => { status.textContent = !s ? 'not found' : !s.paired ? 'not paired yet' : s.online ? '● online' : 'offline'; });
    return li;
  }));
}

// ---------- Add camera / pairing ----------
let pairPoll;
$('addBtn').onclick = () => { $('addForm').hidden = false; $('codeBox').hidden = true; $('camName').value = ''; $('addDlg').showModal(); };
$('createBtn').onclick = async (e) => {
  if (!$('camName').value.trim()) return;
  e.preventDefault();
  const r = await fetch('/api/cameras', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: $('camName').value.trim() }) });
  const cam = await r.json();
  store.save([...store.list(), { cameraId: cam.cameraId, name: cam.name, ownerToken: cam.ownerToken }]);
  $('addForm').hidden = true; $('codeBox').hidden = false;
  $('pairCode').textContent = cam.pairCode;
  $('pairStatus').textContent = 'Waiting for the phone… the code works for 10 minutes.';
  clearInterval(pairPoll);
  pairPoll = setInterval(async () => {
    const s = await fetch(`/api/cameras/${cam.cameraId}`, { headers: { 'x-owner-token': cam.ownerToken } }).then((x) => x.json());
    if (s.paired) { clearInterval(pairPoll); $('pairStatus').textContent = '✓ Paired! You can watch it now.'; renderList(); }
  }, 3000);
  renderList();
};
$('doneBtn').onclick = () => { clearInterval(pairPoll); $('addDlg').close(); };

// ---------- Live view ----------
let ws, pc, current, micTrack, audioSender, wsRetry = 0, closing = false;

function setState(text, cls = '') { $('liveState').textContent = text; $('liveState').className = `pill ${cls}`; }

function openLive(cam) {
  current = cam; closing = false;
  $('listView').hidden = true; $('addBtn').hidden = true; $('liveView').hidden = false;
  $('liveName').textContent = cam.name;
  connectWs();
}

function closeLive() {
  closing = true;
  stopRecording();
  stopTalk();
  pc?.close(); pc = null;
  $('netStats').textContent = ''; $('camInfo').textContent = '';
  ws?.close(); ws = null;
  $('video').srcObject = null;
  $('liveView').hidden = true; $('listView').hidden = false; $('addBtn').hidden = false;
  renderList();
}
$('backBtn').onclick = closeLive;

function connectWs() {
  setState('Connecting…');
  ws = new WebSocket(wsUrl({ role: 'viewer', cameraId: current.cameraId, token: current.ownerToken }));
  ws.onmessage = async (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'hello' || msg.type === 'camera-status') {
      wsRetry = 0;
      if (msg.online) startPeer(); else { teardownPeer(); setState('Camera offline', 'bad'); }
    } else if (msg.type === 'camera-info') {
      showCamInfo(msg.info);
    } else if (msg.type === 'signal' && pc) {
      const d = msg.data;
      if (d.sdp) await pc.setRemoteDescription(d.sdp);
      else if (d.candidate) await pc.addIceCandidate(d.candidate).catch(() => {});
    }
  };
  ws.onclose = (ev) => {
    if (closing) return;
    if (ev.code === 4401) return setState('Not allowed', 'bad');
    teardownPeer();
    setState('Reconnecting…');
    setTimeout(connectWs, Math.min(1000 * 2 ** wsRetry++, 15000));
  };
}

function teardownPeer() {
  stopRecording();
  if (micTrack) stopTalk();
  pc?.close(); pc = null;
  $('netStats').textContent = '';
}

async function startPeer() {
  teardownPeer();
  const { iceServers } = await fetch(`/api/ice?cameraId=${current.cameraId}`, { headers: { 'x-token': current.ownerToken } }).then((r) => r.json());
  const p = (pc = new RTCPeerConnection({ iceServers }));
  p.addTransceiver('video', { direction: 'recvonly' });
  audioSender = p.addTransceiver('audio', { direction: 'sendrecv' }).sender; // talk-back goes here via replaceTrack
  const stream = new MediaStream();
  p.ontrack = (e) => { stream.addTrack(e.track); $('video').srcObject = stream; };
  p.onicecandidate = (e) => e.candidate && ws?.send(JSON.stringify({ type: 'signal', data: { candidate: e.candidate } }));
  p.onconnectionstatechange = () => {
    if (pc !== p) return;
    const s = p.connectionState;
    if (s === 'connected') setState('Live', 'ok');
    else if (s === 'failed') { setState('Reconnecting…'); setTimeout(() => pc === p && startPeer(), 1500); }
    else if (s === 'disconnected') setState('Weak network…');
  };
  watchStats(p);
  await p.setLocalDescription(await p.createOffer());
  ws.send(JSON.stringify({ type: 'signal', data: { sdp: p.localDescription } }));
}

// Phone health sent by vhmon about once a minute (heat, memory, drops) for the overnight test.
function showCamInfo(i) {
  if (!i || typeof i.tempC !== 'number') return;
  const up = `${Math.floor(i.uptimeMin / 60)}h${String(i.uptimeMin % 60).padStart(2, '0')}m`;
  const hot = i.tempC >= 42 || i.thermal >= 3 ? ' 🔥' : '';
  $('camInfo').textContent = `Phone: ${i.tempC.toFixed(1)}°C${hot} (max ${i.maxTempC.toFixed(1)}) · 🔋${i.battery}%${i.charging ? '⚡' : ''} · `
    + `app ${i.pssMb} MB · up ${up} · drops ${i.wsDrops} · ${i.device || ''}`;
}

// Connection stats for network testing: direct vs relay (TURN), bitrate, data used.
function watchStats(p) {
  const t0 = Date.now(); let last = null;
  const tick = async () => {
    if (pc !== p) return;
    const stats = await p.getStats(); let pair, bytes = 0;
    stats.forEach((r) => {
      if (r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId);
      if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded' && !pair) pair = r;
    });
    if (pair) {
      bytes = pair.bytesReceived + pair.bytesSent;
      const loc = stats.get(pair.localCandidateId), rem = stats.get(pair.remoteCandidateId);
      const relay = loc?.candidateType === 'relay' || rem?.candidateType === 'relay';
      const kbps = last ? ((bytes - last.bytes) * 8) / (Date.now() - last.at) : 0;
      const mb = bytes / 1e6, hrs = (Date.now() - t0) / 3.6e6;
      $('netStats').textContent = `${relay ? 'RELAY (TURN)' : 'DIRECT'} ${loc?.protocol || ''}/${loc?.candidateType || '?'}→${rem?.candidateType || '?'} · ${kbps.toFixed(0)} kbps · ${mb.toFixed(1)} MB · ~${hrs > 0.01 ? (mb / hrs).toFixed(0) : '–'} MB/h`;
      last = { bytes, at: Date.now() };
    }
    setTimeout(tick, 2000);
  };
  tick();
}

// Sound: browsers only autoplay muted video, so the viewer taps once to hear the room.
$('soundBtn').onclick = () => {
  const v = $('video'); v.muted = !v.muted; v.play();
  $('soundBtn').textContent = v.muted ? '🔇 Tap for sound' : '🔊 Sound on';
};

$('fullBtn').onclick = () => {
  const el = $('video');
  (el.requestFullscreen || el.webkitEnterFullscreen)?.call(el);
};

// ---------- Talk-back ----------
async function startTalk() {
  if (!pc) return;
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    micTrack = s.getAudioTracks()[0];
    await audioSender.replaceTrack(micTrack);
    $('talkBtn').classList.add('on'); $('talkBtn').textContent = '🎙️ Stop talking';
  } catch { alert('Microphone permission is needed to talk.'); }
}
function stopTalk() {
  audioSender?.replaceTrack(null).catch(() => {});
  micTrack?.stop(); micTrack = null;
  $('talkBtn').classList.remove('on'); $('talkBtn').textContent = '🎙️ Talk';
}
$('talkBtn').onclick = () => (micTrack ? stopTalk() : startTalk());

// ---------- Recording (in this browser only) ----------
let rec, chunks = [], recStart, recTimer;
const pickMime = () => ['video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4;codecs=avc1,mp4a', 'video/mp4']
  .find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';

function startRecording() {
  const stream = $('video').srcObject;
  if (!stream || !stream.getVideoTracks().length) return alert('Wait until the video is live.');
  const mimeType = pickMime();
  rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  rec.onstop = saveRecording;
  rec.start(1000);
  recStart = Date.now();
  $('recBadge').hidden = false; $('recBtn').classList.add('on'); $('recBtn').textContent = '⏹ Stop';
  recTimer = setInterval(() => {
    const s = Math.floor((Date.now() - recStart) / 1000);
    $('recTime').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }, 500);
}
function stopRecording() {
  if (rec && rec.state !== 'inactive') rec.stop();
  clearInterval(recTimer);
  $('recBadge').hidden = true; $('recBtn').classList.remove('on'); $('recBtn').textContent = '⏺ Record';
}
function saveRecording() {
  const type = rec.mimeType || 'video/webm';
  const blob = new Blob(chunks, { type });
  chunks = []; rec = null;
  if (!blob.size) return;
  const ext = type.includes('mp4') ? 'mp4' : 'webm';
  const ts = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `${current?.name || 'monitor'}-${ts}.${ext}` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
$('recBtn').onclick = () => (rec ? stopRecording() : startRecording());
window.addEventListener('beforeunload', (e) => { if (rec) { e.preventDefault(); e.returnValue = ''; } });

renderList();
