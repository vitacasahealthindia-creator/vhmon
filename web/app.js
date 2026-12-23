// vhmon web app: sign-in, cameras per account (/<handle>/<slug>), personas, live view, talk-back, local recording.
const $ = (id) => document.getElementById(id);
const VIEWS = ['loading', 'landingView', 'authView', 'handleView', 'listView', 'accountView', 'liveView', 'alertsView', 'guestView', 'adminView', 'monitorView', 'notFoundView'];
const show = (id) => { if (id !== 'listView') closeTiles(); for (const v of VIEWS) $(v).hidden = v !== id; window.scrollTo(0, 0); };
const wsUrl = (q) => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?${new URLSearchParams(q)}`;
document.querySelectorAll('.origin').forEach((e) => { e.textContent = location.host; });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');

let sb, config, me = null;

// ---------- API ----------
async function token() { return (await sb.auth.getSession()).data.session?.access_token; }
async function api(path, { method = 'GET', body } = {}) {
  const r = await fetch(path, {
    method,
    headers: { authorization: `Bearer ${await token()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401) { await sb.auth.signOut(); throw new Error('Please sign in again.'); }
  const j = r.status === 204 ? {} : await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `Error ${r.status}`), { status: r.status });
  return j;
}

// ---------- Boot + routing ----------
async function boot() {
  config = await fetch('/api/config').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!config) { $('loading').textContent = 'The server is not set up for accounts yet.'; return; }
  sb = supabase.createClient(config.supabaseUrl, config.supabaseKey);
  const oauthErr = new URLSearchParams(location.hash.slice(1)).get('error_description') || new URLSearchParams(location.search).get('error_description');
  if (oauthErr) accountMsg = bannedMsg(oauthErr);
  $('personaType').replaceChildren(...Object.entries(config.personas).map(([k, p]) => new Option(`${p.icon} ${p.label}`, k)));
  sb.auth.onAuthStateChange((event) => { if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') route(); });
  window.addEventListener('popstate', route);
  await route();
}

function go(path) { if (location.pathname !== path) history.pushState(null, '', path); route(); }
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[href^="/"]');
  if (a && !e.metaKey && !e.ctrlKey && a.getAttribute('href') !== '/privacy') { e.preventDefault(); go(a.getAttribute('href')); } // /privacy is its own page
});

let routing = Promise.resolve();
function route() { routing = routing.then(doRoute, doRoute); return routing; }
// Routes: /  (public home) · /login · /signup · /account · /<handle> (my devices) · /<handle>/<device> (live)
//         · /<handle>/<device>/alerts (its alerts + alert settings)
let accountMsg = '';
const bannedMsg = (m) => (/banned/i.test(m || '') ? 'This account is paused or blocked. Contact support: WhatsApp +91 72592 55869 or vitacasahealthindia@gmail.com.' : m);
async function doRoute() {
  closeLive(); closeAlertsPage(); hideMenu(); closeGuest(); closeMonitor();
  const path = location.pathname.replace(/\/+$/, '') || '/';
  if (path === '/privacy') { location.replace('/privacy'); return; } // plain page served by the server
  const sm = path.match(/^\/s\/([A-Za-z0-9_-]{32})$/);
  if (sm) { renderNav(); return openGuest(sm[1]); } // share link: no account needed
  const session = (await sb.auth.getSession()).data.session;
  me = null;
  if (session) {
    try { me = await api('/api/me'); me.user = session.user; }
    catch (err) { me = null; if (err.status === 403) { accountMsg = err.message; await sb.auth.signOut(); } }
  }
  if (!me && accountMsg) { // paused or blocked by the admin
    history.replaceState(null, '', '/login'); setAuthMode(false); renderNav(); show('authView');
    $('authMsg').textContent = accountMsg; accountMsg = ''; return;
  }
  renderNav();
  if (!me) {
    if (path === '/') { document.title = 'vhmon — turn an old phone into a baby & patient monitor'; return show('landingView'); }
    if (path === '/login' || path === '/signup') { setAuthMode(path === '/signup'); return show('authView'); }
    // A bookmarked private page: sign in first, then come back to it.
    sessionStorage.setItem('next', path + location.hash);
    history.replaceState(null, '', '/login'); setAuthMode(false); return show('authView');
  }
  if (!me.handle) return show('handleView');
  const home = `/${me.handle}`;
  document.querySelectorAll('.myHandle').forEach((e) => { e.textContent = me.handle; });
  if (path === '/') { document.title = 'vhmon — turn an old phone into a baby & patient monitor'; return show('landingView'); }
  if (path === '/login' || path === '/signup') { // just signed in → the console (or the page they were going to)
    const next = sessionStorage.getItem('next'); sessionStorage.removeItem('next');
    history.replaceState(null, '', next || home);
    return doRoute();
  }
  if (path === '/account') return renderAccount();
  if (path === '/admin') { if (!me.isAdmin) return show('notFoundView'); return openAdmin(); }
  if (path === '/admin/monitor') { if (!me.isAdmin) return show('notFoundView'); return openMonitor(); }
  const m = path.match(/^\/([^/]+)(?:\/([^/]+)(\/alerts)?)?$/);
  if (m && !m[2]) {
    if (m[1].toLowerCase() !== me.handle) return show('notFoundView');
    document.title = `Console · vhmon`;
    show('listView'); renderList(); renderPush();
    return;
  }
  if (m) {
    let cam;
    try { cam = await api(`/api/cameras/by-path/${encodeURIComponent(m[1])}/${encodeURIComponent(m[2])}`); }
    catch { return show('notFoundView'); }
    // Old links (…#policy) now live on the alerts page.
    if (!m[3] && location.hash === '#policy') { history.replaceState(null, '', `${cam.url}/alerts`); return openAlertsPage(cam); }
    return m[3] ? openAlertsPage(cam) : openLive(cam);
  }
  show('notFoundView');
}

function renderNav() {
  $('navOut').hidden = !!me; $('acct').hidden = !me;
  if (me) {
    $('navHome').href = me.handle ? `/${me.handle}` : '/';
    $('acctHandle').textContent = me.handle ? `@${me.handle}` : me.email;
    const pic = me.user?.user_metadata?.avatar_url || me.user?.user_metadata?.picture;
    Object.assign($('navAvatar'), { hidden: !pic, src: pic || '' });
    $('ctaConsole').href = $('navHome').href;
  }
  $('homeLink').href = '/'; // the logo is always the public home page; "Console" is the account
  $('ctaOut').hidden = !!me; $('ctaIn').hidden = !me;
  $('navAdmin').hidden = !me?.isAdmin;
}

// ---------- Sign in / sign up ----------
let signingUp = false;
function setAuthMode(up) {
  signingUp = up;
  $('authTitle').textContent = up ? 'Create your account' : 'Sign in';
  $('authBtn').textContent = up ? 'Create account' : 'Sign in';
  $('password').autocomplete = up ? 'new-password' : 'current-password';
  $('authToggle').textContent = up ? 'Have an account? Sign in' : 'New here? Create an account';
  $('authToggle').href = up ? '/login' : '/signup';
  $('authMsg').textContent = '';
}

$('authForm').onsubmit = async (e) => {
  e.preventDefault();
  const email = $('email').value.trim(), password = $('password').value;
  $('authBtn').disabled = true; $('authMsg').textContent = '';
  try {
    const { data, error } = signingUp
      ? await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.origin + '/' } })
      : await sb.auth.signInWithPassword({ email, password });
    if (error) throw error;
    if (signingUp && !data.session) $('authMsg').textContent = 'Check your email and tap the link to confirm, then sign in.';
  } catch (err) { $('authMsg').textContent = bannedMsg(err.message); }
  $('authBtn').disabled = false;
};
$('googleBtn').onclick = async () => {
  // Come back to /login; the router then continues to the page that was asked for (or the user's home).
  const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + '/login' } });
  if (error) $('authMsg').textContent = error.message;
};
$('signOutBtn').onclick = $('navSignOut').onclick = async () => { await sb.auth.signOut(); go('/'); };

$('handle').oninput = () => { $('handlePreview').textContent = $('handle').value.toLowerCase() || 'your-handle'; };
$('handleForm').onsubmit = async (e) => {
  e.preventDefault();
  try { const r = await api('/api/me/handle', { method: 'PUT', body: { handle: $('handle').value.toLowerCase().trim() } }); go(`/${r.handle}`); }
  catch (err) { $('handleMsg').textContent = err.message; }
};

// ---------- My devices: YouTube-style grid with live tiles ----------
let cams = [];
const tiles = new Map(); // cameraId -> { li, cam, live: TileLive }

async function renderList() {
  try { cams = await api('/api/cameras'); } catch (err) { $('emptyMsg').textContent = err.message; return; }
  $('emptyMsg').hidden = cams.length > 0;
  renderLimit(cams.length);
  renderAlertsHead();
  const ids = new Set(cams.map((c) => c.cameraId));
  for (const [id, t] of tiles) if (!ids.has(id)) { t.live.close(); t.li.remove(); tiles.delete(id); }
  cams.forEach((c, i) => {
    let t = tiles.get(c.cameraId);
    if (!t) { t = makeTile(c); tiles.set(c.cameraId, t); }
    t.cam = c; t.live.cam = c;
    setRotation(t.live.video, c.settings?.rotation);
    if ($('camList').children[i] !== t.li) $('camList').insertBefore(t.li, $('camList').children[i] || null);
    fillTile(t);
  });
}
function closeTiles() { for (const t of tiles.values()) { t.live.close(); t.li.remove(); } tiles.clear(); }

// Full screen on the tile itself (its controls stay on top). iPhone Safari can only full-screen the video.
const isFullscreen = (el) => (document.fullscreenElement || document.webkitFullscreenElement) === el;
// ---------- Rotation: the phone can be mounted any way round; viewers turn the picture to match ----------
// Saved with the camera (settings.rotation), so every tile, page and viewer shows it the same way.
function setRotation(video, deg) { video.dataset.rot = String(deg || 0); fitRotation(video); rotObs.observe(video.parentElement); }
function fitRotation(video) {
  const deg = +video.dataset.rot || 0, st = video.style;
  if (deg % 180 === 0) { Object.assign(st, { position: '', width: '', height: '', left: '', top: '', transform: deg ? 'rotate(180deg)' : '' }); return; }
  // Sideways: give the video the box's height as its width (and vice versa), centre it, then turn it.
  const w = video.parentElement.clientWidth, h = video.parentElement.clientHeight;
  Object.assign(st, { position: 'absolute', width: `${h}px`, height: `${w}px`, left: `${(w - h) / 2}px`, top: `${(h - w) / 2}px`, transform: `rotate(${deg}deg)` });
}
const rotObs = new ResizeObserver((es) => es.forEach((e) => e.target.querySelectorAll('video[data-rot]').forEach(fitRotation)));
async function rotateCamera(cam) {
  const deg = ((cam.settings?.rotation || 0) + 90) % 360;
  cam.settings = { ...cam.settings, rotation: deg };
  if (current?.cameraId === cam.cameraId) { current.settings = cam.settings; setRotation($('video'), deg); }
  const t = tiles.get(cam.cameraId); if (t) { t.cam.settings = cam.settings; setRotation(t.live.video, deg); }
  try { await api(`/api/cameras/${cam.cameraId}`, { method: 'PATCH', body: { rotation: deg } }); } catch {}
}

/** One click → [single] (after a short wait, so a double click doesn't also trigger it), double click → [dbl]. */
function onVideoClicks(el, ignore, single, dbl) {
  let timer = null;
  el.addEventListener('click', (e) => {
    if (ignore(e) || e.detail > 1) return;
    clearTimeout(timer); timer = setTimeout(() => { timer = null; countClick('video:click'); single(e); }, 250);
  });
  el.addEventListener('dblclick', (e) => { if (ignore(e)) return; clearTimeout(timer); timer = null; e.preventDefault(); countClick('video:dblclick'); dbl(e); });
}
function toggleFullscreen(el, video) {
  if (isFullscreen(el)) return (document.exitFullscreen || document.webkitExitFullscreen)?.call(document);
  if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
  else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
  else video.webkitEnterFullscreen?.();
}
document.addEventListener('fullscreenchange', () => tiles.forEach((t) => t.live.render()));
document.addEventListener('webkitfullscreenchange', () => tiles.forEach((t) => t.live.render()));

// ▶ Play all: turn on every online camera so the whole grid plays at once.
$('playAllBtn').onclick = () => tiles.forEach((t) => { if (t.live.online && !t.live.isLive()) t.live.turnOn(); });
function updatePlayAll() { $('playAllBtn').hidden = ![...tiles.values()].some((t) => t.live.online && !t.live.isLive() && !t.live.turningOn); }

function makeTile(c) {
  const li = document.createElement('li');
  li.className = 'tile';
  li.innerHTML = `<div class="tile-top"><span class="side-label"></span><button class="alert-badge" hidden title="Open alerts"></button></div>
    <div class="tile-media"><div class="thumb" role="link" tabindex="0">
      <video muted playsinline autoplay></video><span class="big"></span>
      <button class="play" title="Turn the camera on here">▶</button>
      <span class="chip tl"></span><div class="chips-tr"><span class="chip rec-chip" hidden></span><span class="chip bat" hidden></span></div>
    </div>
    <div class="tile-ctl tile-bar" hidden>
      <button data-c="playstop" title="Stop the camera">⏹</button>
      <button data-c="rec" class="rec-btn" title="Record"><span class="dot"></span></button>
      <button data-c="talk" class="talk-btn" title="Talk (two-way: you hear them, they hear you)"></button>
      <button data-c="rotate" title="Rotate the picture 90°">⟳</button>
      <button data-c="sound" title="Sound">🔇</button>
      <button data-c="full" title="Full screen">⛶</button>
      <span class="grow"></span>
      <button data-c="gear" title="Camera settings" aria-haspopup="menu">⚙</button>
      <div class="tile-ctl gear-pop" role="menu" hidden>
        <button data-c="flip" role="menuitem">🔄 Switch to front camera</button>
        <div class="gear-row">🔍 Zoom <span class="zoom-ctl"><button data-c="zoom-out" title="Zoom out">−</button><span class="zoom-val">1×</span><button data-c="zoom-in" title="Zoom in">+</button></span></div>
        <button data-c="back" role="menuitem">🔦 Back light</button>
        <button data-c="front" role="menuitem">💡 Front light</button>
        <button data-c="share" role="menuitem" title="A link anyone can open without an account, until it expires">🔗 Share link</button>
        <button data-c="msg" role="menuitem" title="Send a message now or schedule reminders">⏰ Messages &amp; reminders</button>
        <button data-c="loc" role="menuitem" title="Show where the phone is on a map">📍 Location</button>
        <button data-c="ring" role="menuitem" title="Ring the phone loudly (up to 60 s)">🔔 Ring</button>
        <button data-c="vibrate" role="menuitem" title="Vibrate the phone once">📳 Vibrate</button>
      </div>
    </div>
    </div>
    <div class="meta"><span class="avatar"></span><div class="info"><b></b><small class="l1"></small><small class="l2"></small></div>
      <button class="dots" aria-label="Device menu" title="Configure this device">⋮</button></div>`;
  const t = { li, cam: c };
  t.live = new TileLive(c, li);
  const thumb = li.querySelector('.thumb');
  // Live: open the device page. Not live: ▶ turns the camera on right here.
  // On the video: one click stops/resumes the camera, a double click toggles full screen.
  onVideoClicks(thumb, (e) => e.closedMenu || e.target.closest('.tile-ctl') || e.target.closest('.play'),
    () => { if (!t.cam.paired || !t.live.online) { if (!t.cam.share) go(t.cam.url); } else t.live.playStop(); },
    () => toggleFullscreen(li.querySelector('.tile-media'), t.live.video));
  // The name under the video opens the device page.
  const info = li.querySelector('.meta .info');
  if (!c.share) { info.title = 'Open the device page'; info.onclick = () => go(t.cam.url); }
  li.querySelector('.play').onclick = (e) => { e.stopPropagation(); t.live.turnOn(); };
  li.querySelectorAll('.tile-ctl').forEach((bar) => { bar.onclick = (e) => {
    e.stopPropagation();
    const c2 = e.target.closest('[data-c]')?.dataset.c; const st = t.live.state || {};
    const pop = li.querySelector('.gear-pop');
    if (c2 === 'gear') { pop.hidden = !pop.hidden; return; }
    if (c2 === 'flip') pop.hidden = true; // lights stay open so you see them come on
    if (c2 === 'flip') t.live.command('flip');
    if (c2 === 'back') toggleLight((n, v) => t.live.command(n, v), st, 'back', t.cam.cameraId);
    if (c2 === 'front') toggleLight((n, v) => t.live.command(n, v), st, 'front', t.cam.cameraId);
    if (c2 === 'playstop') t.live.playStop();
    if (c2 === 'zoom-in' || c2 === 'zoom-out') { // show the new zoom right away; the phone's state confirms it
      const z = nextZoom(st, c2 === 'zoom-in' ? 1 : -1); t.live.command('zoom', z);
      if (t.live.state) { t.live.state.zoom = z; t.live.render(); }
    }
    if (c2 === 'share') { pop.hidden = true; openShare(t.cam); }
    if (c2 === 'msg') { pop.hidden = true; openMsg(t.cam, (n, v) => t.live.command(n, v), () => t.live.state); }
    if (c2 === 'loc') { pop.hidden = true; openMap(t.cam, (n) => t.live.command(n), t.live.info); }
    if (c2 === 'ring') t.live.command('ring', !st.ringing);
    if (c2 === 'vibrate') t.live.command('vibrate');
    if (c2 === 'rec') t.live.rec.toggle();
    if (c2 === 'talk') t.live.toggleTalk();
    if (c2 === 'rotate') rotateCamera(t.cam);
    if (c2 === 'sound') { t.live.video.muted = !t.live.video.muted; t.live.video.play().catch(() => {}); t.live.render(); }
    if (c2 === 'full') toggleFullscreen(li.querySelector('.tile-media'), t.live.video);
  }; });
  li.querySelector('.tile-top .alert-badge').onclick = (e) => { e.stopPropagation(); openAlertsPopup(t.cam); };
  li.querySelector('.dots').onclick = (e) => { e.stopPropagation(); openMenu(e.currentTarget, t.cam); };
  return t;
}

function fillTile(t) {
  const { li, cam: c } = t, p = c.phone;
  li.querySelector('.big').textContent = c.persona.icon;
  li.querySelector('.avatar').textContent = c.persona.icon;
  li.querySelector('b').textContent = c.name;
  // Per-device 🚨 count above the video only when there are several devices (the page header shows the total).
  Object.assign(li.querySelector('.tile-top .alert-badge'), { hidden: !c.openAlerts || cams.length < 2, textContent: `🚨 ${c.openAlerts}` });
  const bat = t.live.battery ?? p;
  Object.assign(li.querySelector('.chip.bat'), { hidden: !bat, textContent: bat ? `🔋${bat.battery}%${bat.charging ? '⚡' : ''}` : '' });
  li.querySelector('.l1').textContent = [c.persona.name, c.policy?.mode === 'watch' ? '👁 watching' : null].filter(Boolean).join(' · ') || c.url;
  li.querySelector('.l2').textContent = !c.paired ? 'Pair a phone to start'
    : c.online ? `${NETWORK[p?.network] || 'online'}${p ? ` · ${Math.round(p.tempC)}°C${p.tempC >= 42 ? ' 🔥 hot — ⏹ to cool it' : ''}` : ''}`
    : p ? `last seen ${ago(Date.now() - p.at)}` : 'offline';
  t.live.render();
}

/** A small live viewer per tile: its own signaling socket, muted video, and quick controls. */
class TileLive {
  constructor(cam, li) {
    Object.assign(this, { cam, li, video: li.querySelector('video'), ws: null, pc: null, state: null, online: cam.online,
      closed: false, retry: 0, starting: false, connected: false, turningOn: false, battery: null, audioSender: null, mic: null });
    this.rec = makeRecorder(() => this.video.srcObject, () => this.cam.name, () => this.render());
    if (cam.paired) this.connect();
  }
  isLive() { return this.online && (this.state ? this.state.streaming : true); }
  connect() {
    const sock = (this.ws = new WebSocket(wsUrl({ role: 'viewer', cameraId: this.cam.cameraId })));
    sock.onopen = async () => sock.send(JSON.stringify(this.cam.share ? { type: 'auth', share: this.cam.share } : { type: 'auth', token: await token() }));
    sock.onmessage = async (ev) => {
      if (this.ws !== sock) return;
      const m = JSON.parse(ev.data);
      if (m.type === 'hello' || m.type === 'camera-status') { this.retry = 0; this.online = m.online; this.state = m.state || null; this.apply(); }
      else if (m.type === 'camera-state') { this.state = m.state; if (m.state.streaming) this.turningOn = false; this.apply(); }
      else if (m.type === 'camera-info' && m.info) { this.info = m.info; mapInfoArrived(this.cam.cameraId, m.info); }
      if (m.type === 'camera-info' && m.info?.battery !== undefined) { this.battery = { battery: m.info.battery, charging: m.info.charging }; fillTile(tiles.get(this.cam.cameraId) || { li: this.li, cam: this.cam, live: this }); }
      else if (m.type === 'alert') { this.cam.openAlerts = (this.cam.openAlerts || 0) + 1; fillTile(tiles.get(this.cam.cameraId)); renderAlertsHead(); beep(); }
      else if (m.type === 'signal' && this.pc) {
        const d = m.data;
        if (d.sdp) await this.pc.setRemoteDescription(d.sdp).catch(() => {});
        else if (d.candidate) await this.pc.addIceCandidate(d.candidate).catch(() => {});
      }
    };
    sock.onclose = (ev) => {
      if (this.closed || this.ws !== sock) return;
      this.teardown(); this.online = false; this.render();
      if (ev.code === 4401 || ev.code === 4404) return;
      if (ev.code === 4403) { this.cam.onExpired?.(); return; } // share link expired or revoked
      setTimeout(() => this.ws === sock && !this.closed && this.connect(), Math.min(1000 * 2 ** this.retry++, 15000));
    };
  }
  apply() {
    if (this.isLive()) { if (!this.pc && !this.starting) this.start(); } else this.teardown();
    this.render();
  }
  async start() {
    this.starting = true;
    let iceServers;
    try {
      ({ iceServers } = this.cam.share
        ? await (await fetch(`/api/ice?cameraId=${this.cam.cameraId}`, { headers: { 'x-share': this.cam.share } })).json()
        : await api(`/api/ice?cameraId=${this.cam.cameraId}`));
    } catch { this.starting = false; return; }
    this.starting = false;
    if (this.closed || !this.isLive() || this.pc) return;
    const pc = (this.pc = new RTCPeerConnection({ iceServers }));
    pc.addTransceiver('video', { direction: 'recvonly' });
    this.audioSender = pc.addTransceiver('audio', { direction: 'sendrecv' }).sender; // two-way talk from the tile
    const stream = new MediaStream();
    pc.ontrack = (e) => { stream.addTrack(e.track); this.video.srcObject = stream; };
    pc.onicecandidate = (e) => e.candidate && this.ws?.send(JSON.stringify({ type: 'signal', data: { candidate: e.candidate } }));
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      this.connected = pc.connectionState === 'connected';
      if (pc.connectionState === 'failed') report('webrtc-failed', `${this.cam.share ? 'share link' : 'tile'} · ${this.cam.name}`, 'live video connection failed; retrying');
      if (pc.connectionState === 'failed') setTimeout(() => { if (this.pc === pc) { this.teardown(); this.apply(); } }, 1500);
      this.render();
    };
    await pc.setLocalDescription(await pc.createOffer());
    this.ws.send(JSON.stringify({ type: 'signal', data: { sdp: pc.localDescription } }));
  }
  teardown() { this.rec.stop(); this.stopTalk(); this.pc?.close(); this.pc = null; this.connected = false; this.video.srcObject = null; }
  async toggleTalk() {
    if (this.mic) return this.stopTalk();
    if (!this.pc || !this.audioSender) return;
    const m = await getMic(); if (!m) return;
    this.mic = m; await this.audioSender.replaceTrack(m).catch(() => {});
    this.video.muted = false; this.video.play().catch(() => {}); // two-way: hear the room too
    this.render();
  }
  stopTalk() {
    if (!this.mic) return;
    this.audioSender?.replaceTrack(null).catch(() => {}); this.mic.stop(); this.mic = null;
    if (!this.closed) this.render();
  }
  command(name, value) { this.ws?.readyState === 1 && this.ws.send(JSON.stringify({ type: 'command', name, value })); }
  playStop() {
    if (this.isLive() || this.turningOn) { if (!this.cam.share) this.command('camera', false); } // guests can only turn it on
    else this.turnOn();
  }
  turnOn() { if (!this.online) return; this.turningOn = true; this.command('camera', true); this.render(); }
  close() { this.teardown(); this.closed = true; this.ws?.close(); this.ws = null; }
  render() {
    const li = this.li, s = this.state || {}, live = this.isLive(), paired = this.cam.paired;
    const status = !paired ? ['NOT PAIRED', 'off'] : !this.online ? ['OFFLINE', 'off']
      : live ? (this.connected ? ['● LIVE', 'live'] : ['CONNECTING…', 'standby'])
      : this.turningOn ? ['STARTING…', 'standby'] : s.hotStop ? ['🔥 HOT — OFF', 'off'] : s.watchPaused ? ['PAUSED', 'standby'] : ['STANDBY', 'standby'];
    const chip = li.querySelector('.chip.tl'); chip.textContent = status[0]; chip.className = `chip tl ${status[1]}`;
    // Above the video (outside it): which camera you're seeing.
    li.querySelector('.side-label').textContent = live ? `You're seeing the ${s.facing === 'front' ? 'front' : 'back'} camera` : '';
    li.classList.toggle('is-live', live && this.connected);
    li.querySelector('.play').hidden = !paired || !this.online || live || this.turningOn;
    // One line under the video: ⏹/▶, ● record, talk, ⟳, sound, ⛶ … ⚙
    const ps = li.querySelector('[data-c=playstop]');
    li.querySelector('.tile-bar').hidden = !paired || !this.online;
    ps.textContent = live || this.turningOn ? '⏹' : '▶';
    ps.hidden = !!this.cam.share && (live || this.turningOn);
    ps.title = live || this.turningOn ? (s.watching ? 'Stop the camera (pauses watching)' : 'Stop the camera') : (s.watchPaused ? 'Resume (camera on, watching again)' : 'Turn the camera on');
    const media = live && this.connected;
    const rb = li.querySelector('[data-c=rec]'), tb = li.querySelector('[data-c=talk]');
    rb.hidden = !media && !this.rec.on; tb.hidden = !media;
    ['rotate', 'sound', 'full'].forEach((k) => { li.querySelector(`[data-c=${k}]`).hidden = !media; });
    renderRecBtn(rb, this.rec); renderTalkBtn(tb, !!this.mic);
    Object.assign(li.querySelector('.rec-chip'), { hidden: !this.rec.on, textContent: `● ${this.rec.elapsed()}` });
    if (!paired || !this.online) li.querySelector('.gear-pop').hidden = true;
    Object.assign(li.querySelector('[data-c=sound]'), { textContent: this.video.muted ? '🔇' : '🔊', title: this.video.muted ? 'Sound is off — click to hear' : 'Sound on — click to mute' });
    li.querySelector('[data-c=full]').textContent = isFullscreen(li.querySelector('.tile-media')) ? '🗗' : '⛶';
    const ctl = li.querySelector('.gear-pop');
    const flip = ctl.querySelector('[data-c=flip]');
    flip.disabled = !live;
    flip.textContent = s.facing === 'front' ? '🔄 Switch to back camera' : '🔄 Switch to front camera';
    const lb = lightView(s, 'back', this.cam.cameraId, () => this.render()), lf = lightView(s, 'front', this.cam.cameraId, () => this.render());
    const bb = ctl.querySelector('[data-c=back]'), fb = ctl.querySelector('[data-c=front]');
    renderZoom(s, live, ctl.querySelector('[data-c=zoom-out]'), ctl.querySelector('[data-c=zoom-in]'), ctl.querySelector('.zoom-val'));
    bb.textContent = lightLabel('🔦 Back light', lb, 'back'); fb.textContent = lightLabel('💡 Front light', lf, 'front');
    bb.classList.toggle('active', lb.lit); bb.classList.toggle('pending', lb.pending); bb.classList.toggle('warn', lb.failed);
    bb.disabled = s.hasTorch === false;
    fb.classList.toggle('active', lf.lit); fb.classList.toggle('pending', lf.pending); fb.classList.toggle('warn', lf.failed);
    bb.title = lb.needsFlip ? 'This phone can\'t use its back light with the front camera: tap to switch to the back camera with the light on' : lb.lit ? 'Back light is on' : lb.failed ? notLitMsg('back', s) : 'Back light';
    fb.title = lf.lit ? 'Front light is on' : lf.failed ? notLitMsg('front', s) : s.frontLed ? 'Front light' : 'Front light (phone screen)';
    ctl.title = lightProblem(s);
    if (msgCtx?.cameraId === this.cam.cameraId) renderMsg();
    const rg = ctl.querySelector('[data-c=ring]');
    rg.classList.toggle('active', !!s.ringing); rg.textContent = s.ringing ? '🔕 Stop ring' : '🔔 Ring';
    rg.disabled = ctl.querySelector('[data-c=vibrate]').disabled = !this.online || !s.fullControl;
    updatePlayAll();
  }
}

// ---------- ⋮ menu: configure one device ----------
let menuCam = null;
function openMenu(btn, cam) {
  menuCam = cam;
  const m = $('devMenu'), r = btn.getBoundingClientRect();
  m.hidden = false;
  const w = m.offsetWidth;
  m.style.top = `${window.scrollY + r.bottom + 4}px`;
  m.style.left = `${Math.max(8, Math.min(window.scrollX + r.right - w, window.scrollX + document.documentElement.clientWidth - w - 8))}px`;
  m.querySelector('a').focus();
}
function hideMenu() { $('devMenu').hidden = true; }
document.addEventListener('click', (e) => { if (!e.target.closest('#devMenu')) hideMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideMenu(); });
$('devMenu').onclick = async (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act; const c = menuCam;
  if (!act || !c) return;
  hideMenu();
  if (act === 'watch') go(c.url);
  else if (act === 'policy') go(`${c.url}/alerts`);
  else if (act === 'edit') openCamDialog(c);
  else if (act === 'pair') {
    try { const r = await api(`/api/cameras/${c.cameraId}/pair-code`, { method: 'POST' }); showPairCode(c.cameraId, r.pairCode, c.paired); }
    catch (err) { alert(err.message); }
  } else if (act === 'share') openShare(c);
  else if (act === 'copy') {
    await navigator.clipboard?.writeText(location.origin + c.url).catch(() => {});
    $('pushStatus').textContent = `Link copied: ${location.host}${c.url}`;
  } else if (act === 'delete') {
    if (!confirm(`Delete "${c.name}"? The phone will be unpaired and its alert history removed.`)) return;
    try { await api(`/api/cameras/${c.cameraId}`, { method: 'DELETE' }); renderList(); } catch (err) { alert(err.message); }
  }
};

// ---------- Account ----------
async function renderAccount() {
  document.title = 'Profile · vhmon';
  show('accountView');
  const home = `/${me.handle}`, u = me.user || {}, md = u.user_metadata || {};
  const provider = u.app_metadata?.provider || 'email';
  $('acName').textContent = md.full_name || md.name || '—';
  $('acProvider').textContent = provider === 'google' ? 'Google' : provider === 'email' ? 'Email and password' : provider;
  $('acSince').textContent = u.created_at ? new Date(u.created_at).toLocaleDateString([], { dateStyle: 'long' }) : '—';
  const pic = md.avatar_url || md.picture;
  Object.assign($('acAvatar'), { hidden: !pic, src: pic || '' });
  $('acEmail').textContent = me.email; $('acHandle').textContent = `@${me.handle}`;
  // Password: Google users can add one (then email + password works too); everyone can change theirs.
  const viaGoogle = (u.identities || []).some((i) => i.provider === 'google') || (u.app_metadata?.providers || [provider]).includes('google');
  $('pwHint').textContent = viaGoogle
    ? `You sign in with Google. If you like, set a password too — then you can also sign in with ${me.email} and that password.`
    : 'Change the password you use to sign in.';
  $('pwBtn').textContent = viaGoogle ? 'Set password' : 'Change password';
  $('pwUser').value = me.email; $('pwNew').value = ''; $('pwAgain').value = ''; $('pwMsg').textContent = '';
  Object.assign($('acHome'), { href: home, textContent: location.host + home }); $('acHome2').href = home;
  $('acConfirm').value = ''; $('acDelete').disabled = true; $('acMsg').textContent = '';
  try { const list = await api('/api/cameras'); $('acDevices').textContent = `${list.length} device${list.length === 1 ? '' : 's'}`; } catch {}
}
$('pwForm').onsubmit = async (e) => {
  e.preventDefault();
  const pw = $('pwNew').value;
  if (pw !== $('pwAgain').value) { $('pwMsg').textContent = "The two passwords don't match."; return; }
  if (pw.length < 8) { $('pwMsg').textContent = 'Use at least 8 characters.'; return; }
  $('pwBtn').disabled = true; $('pwMsg').textContent = 'Saving…';
  const { error } = await sb.auth.updateUser({ password: pw });
  $('pwBtn').disabled = false;
  if (error) {
    $('pwMsg').textContent = /reauth|recent/i.test(error.message)
      ? 'For safety, sign out and sign in again, then set the password within a few minutes.'
      : error.message;
    return;
  }
  $('pwNew').value = ''; $('pwAgain').value = '';
  $('pwMsg').textContent = `Password saved. You can now sign in with ${me.email} and this password${(me.user?.identities || []).some((i) => i.provider === 'google') || (me.user?.app_metadata?.providers || []).includes('google') ? ', or with Google as before' : ''}.`;
};
$('acCopy').onclick = () => navigator.clipboard?.writeText(location.origin + '/' + me.handle).then(() => { $('acCopy').textContent = 'Copied'; });
$('acConfirm').oninput = () => { $('acDelete').disabled = $('acConfirm').value.trim().toLowerCase() !== me?.handle; };
$('acDelete').onclick = async () => {
  $('acDelete').disabled = true;
  try { await api('/api/me', { method: 'DELETE' }); await sb.auth.signOut(); go('/'); }
  catch (err) { $('acMsg').textContent = err.message; $('acDelete').disabled = false; }
};

// Keep online/offline fresh while the list is on screen.
setInterval(() => { if (!$('listView').hidden && !document.hidden && !$('camDlg').open) renderList(); }, 15000);

// ---------- Add / edit camera + pairing ----------
let pairPoll, editing = null, slugTouched = false;
const slugify = (s) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

function openCamDialog(cam = null) {
  editing = cam; slugTouched = !!cam;
  $('camDlgTitle').textContent = cam ? 'Edit camera' : 'Add a camera';
  $('camSaveBtn').textContent = cam ? 'Save' : 'Get code';
  $('personaType').value = cam?.persona.type || 'baby';
  $('personaName').value = cam?.persona.name || '';
  $('camName').value = cam?.name || '';
  $('camSlug').value = cam?.slug || '';
  $('camMsg').textContent = ''; $('pairCode').textContent = ''; // never show a previous device's code
  $('camForm').hidden = false; $('codeBox').hidden = true;
  $('camDlg').showModal();
}
$('addBtn').onclick = () => openCamDialog();
// Device limit (set by the admin): say so before the form, not after.
function renderLimit(count) {
  const max = me?.deviceLimit, can = me?.canAddDevices !== false;
  const full = !can || (max !== null && max !== undefined && count >= max);
  $('addBtn').disabled = full;
  $('limitNote').hidden = !full;
  $('limitNote').textContent = !can ? 'Adding devices is paused for your account. Contact support (below) for help.'
    : `Your account can have ${max} device${max === 1 ? '' : 's'}. To add more, contact support (below).`;
}
$('camName').oninput = () => { if (!slugTouched) $('camSlug').value = slugify($('camName').value); };
$('camSlug').oninput = () => { slugTouched = true; };

$('camSaveBtn').onclick = async (e) => {
  if (!$('camForm').checkValidity()) return; // let the browser show what's missing
  e.preventDefault();
  const body = {
    name: $('camName').value.trim(),
    slug: $('camSlug').value.trim() || undefined,
    persona: { type: $('personaType').value, name: $('personaName').value.trim() },
  };
  $('camSaveBtn').disabled = true;
  try {
    if (editing) {
      const cam = await api(`/api/cameras/${editing.cameraId}`, { method: 'PATCH', body });
      $('camDlg').close();
      if (current?.cameraId === cam.cameraId) { if (cam.url !== location.pathname) history.replaceState(null, '', cam.url); route(); }
      else renderList();
    } else {
      const cam = await api('/api/cameras', { method: 'POST', body });
      showPairCode(cam.cameraId, cam.pairCode);
      renderList();
    }
  } catch (err) { $('camMsg').textContent = err.message; }
  $('camSaveBtn').disabled = false;
};

function showPairCode(cameraId, code, repair = false) {
  $('camForm').hidden = true; $('codeBox').hidden = false;
  $('pairTitle').textContent = repair ? '📲 Re-pair the phone' : 'Pair the phone';
  $('pairHow').innerHTML = repair ? 'On the phone, open <b>vhmon</b> (reinstall it from the Play Store if needed) and type this code on its pairing screen:' : 'On the old phone, open <b>vhmon</b> and type:';
  $('pairKeeps').hidden = !repair;
  $('pairCode').textContent = code;
  $('pairStatus').textContent = 'Waiting for the phone… the code works for 10 minutes.';
  if (!$('camDlg').open) $('camDlg').showModal();
  clearInterval(pairPoll);
  const since = Date.now();
  pairPoll = setInterval(async () => {
    if (Date.now() - since > 10 * 60 * 1000) { clearInterval(pairPoll); $('pairStatus').textContent = 'The code expired. Close and get a new one.'; return; }
    const s = await api(`/api/cameras/${cameraId}`).catch(() => null);
    if (s?.paired && new Date(s.pairedAt).getTime() > since - 5000) {
      clearInterval(pairPoll);
      $('pairStatus').textContent = `✓ Paired${s.fullControl ? ' with full control' : ''}! You can watch it now.`;
      if (current?.cameraId !== cameraId) renderList();
    }
  }, 3000);
}
$('doneBtn').onclick = () => { clearInterval(pairPoll); $('camDlg').close(); };
$('camDlg').onclose = () => clearInterval(pairPoll);

$('editBtn').onclick = () => current && openCamDialog(current);
$('repairBtn').onclick = $('offlineRepair').onclick = async () => {
  if (!current) return;
  try { const r = await api(`/api/cameras/${current.cameraId}/pair-code`, { method: 'POST' }); showPairCode(current.cameraId, r.pairCode, current.paired); }
  catch (err) { alert(err.message); }
};
$('deleteBtn').onclick = async () => {
  if (!current || !confirm(`Delete "${current.name}"? The phone will be unpaired.`)) return;
  try { await api(`/api/cameras/${current.cameraId}`, { method: 'DELETE' }); go('/'); } catch (err) { alert(err.message); }
};

// ---------- Live view ----------
let ws, pc, current, micTrack, audioSender, wsRetry = 0, closing = false;

function setState(text, cls = '') { $('liveState').textContent = text; $('liveState').className = `pill ${cls}`; }

function openLive(cam) {
  current = cam; closing = false; wsRetry = 0; camOnline = false; camState = null;
  $('offPanel').hidden = true; $('remote').hidden = true; $('noRemote').hidden = true;
  show('liveView');
  $('liveName').textContent = `${cam.persona.icon} ${cam.name}`;
  document.title = `${cam.name} · vhmon`;
  $('manageInfo').textContent = `Link: ${location.host}${cam.url} · ${cam.paired ? `paired ${new Date(cam.pairedAt).toLocaleDateString()}` : 'not paired yet'}`
    + ` · remote control ${cam.fullControl ? 'allowed' : 'not allowed'} on the phone`;
  connectWs();
  loadAlerts();
  $('backHome').href = `/${me.handle}`;
  $('alertsLink').href = `${cam.url}/alerts`;
  setRotation($('video'), cam.settings?.rotation);
  applyStageSize(savedStageSize());
}

// ---------- Resize the live video: drag its right edge, bottom edge or corner (remembered per camera) ----------
const stageEl = $('video').parentElement, viewerEl = $('viewer');
let liveSize = null;
const sizeKey = () => current && `vhmon-size:${current.cameraId}`;
function savedStageSize() { try { return JSON.parse(localStorage.getItem(sizeKey()) || 'null'); } catch { return null; } }
function applyStageSize(sz) {
  liveSize = sz;
  const st = stageEl.style, vs = viewerEl.style;
  if (!sz) { Object.assign(st, { height: '', aspectRatio: '' }); Object.assign(vs, { width: '', marginLeft: '' }); return; }
  const host = viewerEl.parentElement, cs = getComputedStyle(host);
  const inner = host.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const w = Math.round(Math.min(Math.max(240, sz.w), document.documentElement.clientWidth - 16));
  const h = Math.round(Math.min(Math.max(150, sz.h), window.innerHeight * 1.5));
  // Wider than the page column: grow evenly to both sides (stays centred).
  Object.assign(st, { height: `${h}px`, aspectRatio: 'auto' });
  Object.assign(vs, { width: `${w}px`, marginLeft: `${Math.round((inner - w) / 2)}px` });
}
window.addEventListener('resize', () => { if (liveSize) applyStageSize(liveSize); });
stageEl.querySelectorAll('.grip').forEach((g) => {
  g.addEventListener('pointerdown', (e) => {
    e.preventDefault(); g.setPointerCapture(e.pointerId);
    const r = stageEl.getBoundingClientRect(), x0 = e.clientX, y0 = e.clientY, kind = g.dataset.g;
    const move = (ev) => applyStageSize({
      w: kind === 'b' ? r.width : r.width + 2 * (ev.clientX - x0), // centred, so the edge follows the pointer
      h: kind === 'r' ? r.height : r.height + (ev.clientY - y0),
    });
    const up = () => {
      g.removeEventListener('pointermove', move); g.removeEventListener('pointerup', up); g.removeEventListener('pointercancel', up);
      if (liveSize && sizeKey()) localStorage.setItem(sizeKey(), JSON.stringify(liveSize));
    };
    g.addEventListener('pointermove', move); g.addEventListener('pointerup', up); g.addEventListener('pointercancel', up);
  });
  g.addEventListener('dblclick', () => { if (sizeKey()) localStorage.removeItem(sizeKey()); applyStageSize(null); });
  g.addEventListener('click', (e) => e.stopPropagation());
});

// ---------- Alerts page: /<handle>/<device>/alerts ----------
let alertsPoll = null;
function openAlertsPage(cam) {
  current = cam;
  show('alertsView');
  $('alertsName').textContent = `${cam.persona.icon} ${cam.name}`;
  document.title = `Alerts · ${cam.name} · vhmon`;
  $('alertsBack').href = cam.url;
  $('alertsState').textContent = cam.policy?.mode === 'watch' ? '👁 Watching' : 'On demand';
  $('alertsState').className = `pill ${cam.policy?.mode === 'watch' ? 'ok' : ''}`;
  $('policyMsg').textContent = '';
  loadAlerts(); renderPolicy(); renderPush();
  // New alerts show up here within seconds (and beep); push covers the page being closed.
  alertsPoll = setInterval(() => { if (!document.hidden) loadAlerts(true); }, 10_000);
}
function closeAlertsPage(refresh = false) {
  clearInterval(alertsPoll); alertsPoll = null;
  if ($('alertsDlg').contains($('alertsView'))) { // pop-up: put the section back and close
    $('alertsView').hidden = true; $('notFoundView').before($('alertsView'));
    if ($('alertsDlg').open) $('alertsDlg').close();
    current = null;
    if (refresh && !$('listView').hidden) renderList(); // new alert counts after acknowledging
    return;
  }
  if ($('alertsView').hidden) return;
  current = null;
}

// The same alerts page as a pop-up over the devices page.
async function openAlertsPopup(cam) {
  closeAlertsPage();
  try { cam = await api(`/api/cameras/${cam.cameraId}`); } catch {}
  current = cam;
  $('alertsDlg').append($('alertsView'));
  $('alertsView').hidden = false;
  $('alertsName').textContent = `${cam.persona.icon} ${cam.name}`;
  $('alertsBack').href = cam.url;
  $('alertsState').textContent = cam.policy?.mode === 'watch' ? '👁 Watching' : 'On demand';
  $('alertsState').className = `pill ${cam.policy?.mode === 'watch' ? 'ok' : ''}`;
  $('policyMsg').textContent = '';
  alerts = [];
  loadAlerts(); renderPolicy(); renderPush();
  alertsPoll = setInterval(() => { if (!document.hidden) loadAlerts(true); }, 10_000);
  $('alertsDlg').showModal();
}
$('alertsDlgClose').onclick = () => closeAlertsPage(true);
$('alertsDlg').addEventListener('close', () => { if ($('alertsDlg').contains($('alertsView'))) closeAlertsPage(true); }); // Esc
$('alertsDlg').addEventListener('click', (e) => { if (e.target === $('alertsDlg')) closeAlertsPage(true); }); // click on the backdrop

// Devices page header: "🔔 Alerts are on for this device" + the 🚨 total; either opens the alerts pop-up
// (of the device with the most new alerts, or the first device).
function alertsTarget() { return [...cams].sort((a, b) => (b.openAlerts || 0) - (a.openAlerts || 0))[0]; }
function renderAlertsHead() {
  const total = cams.reduce((n, c) => n + (c.openAlerts || 0), 0);
  Object.assign($('alertsTotal'), { hidden: !total, textContent: `🚨 ${total}` });
  $('pushStatus').classList.toggle('linky', cams.length > 0);
}
$('pushStatus').onclick = (e) => { e.preventDefault(); const c = alertsTarget(); if (c) openAlertsPopup(c); };
$('alertsTotal').onclick = () => { const c = alertsTarget(); if (c) openAlertsPopup(c); };

function closeLive() {
  if (!current) return;
  closing = true;
  stopRecording();
  stopTalk();
  pc?.close(); pc = null;
  $('netStats').textContent = ''; $('phonePanel').hidden = true; phoneInfo = null; $('alertBanner').hidden = true;
  ws?.close(); ws = null;
  $('video').srcObject = null;
  current = null;
  document.title = 'vhmon';
}

function connectWs() {
  if (!current) return;
  setState('Connecting…');
  const sock = (ws = new WebSocket(wsUrl({ role: 'viewer', cameraId: current.cameraId })));
  sock.onopen = async () => sock.send(JSON.stringify({ type: 'auth', token: await token() }));
  sock.onmessage = async (ev) => {
    if (ws !== sock) return;
    const msg = JSON.parse(ev.data);
    if (msg.type === 'hello' || msg.type === 'camera-status') {
      wsRetry = 0;
      camOnline = msg.online; camState = msg.state || null;
      applyState();
    } else if (msg.type === 'camera-state') {
      camState = msg.state; applyState();
    } else if (msg.type === 'alert') {
      onLiveAlert(msg.alert);
    } else if (msg.type === 'alert-ack') {
      markAcked(msg.id);
    } else if (msg.type === 'command-error') {
      $('remoteMsg').textContent = msg.error; $('offHint').textContent = msg.error;
    } else if (msg.type === 'camera-info') {
      showCamInfo(msg.info, msg.at);
      if (current) mapInfoArrived(current.cameraId, msg.info);
    } else if (msg.type === 'signal' && pc) {
      const d = msg.data;
      if (d.sdp) await pc.setRemoteDescription(d.sdp);
      else if (d.candidate) await pc.addIceCandidate(d.candidate).catch(() => {});
    }
  };
  sock.onclose = (ev) => {
    if (closing || ws !== sock) return;
    if (ev.code === 4401 || ev.code === 4404) { teardownPeer(); return setState(ev.code === 4404 ? 'Camera deleted' : 'Not allowed', 'bad'); }
    teardownPeer();
    setState('Reconnecting…');
    setTimeout(() => ws === sock && connectWs(), Math.min(1000 * 2 ** wsRetry++, 15000));
  };
}

// ---------- Camera state + remote control ----------
let camOnline = false, camState = null;
// Phones that don't report state yet (older vhmon, the test page) stream whenever they're online.
const isStreaming = () => camOnline && (camState ? camState.streaming : true);

function applyState() {
  if (!current) return;
  const s = camState, streaming = isStreaming(), remote = !!s?.fullControl;
  if (!streaming) $('hotHint').hidden = true;
  if (!camOnline) { teardownPeer(); setState(current.paired ? 'Camera offline' : 'Not paired yet', 'bad'); }
  else if (!streaming) { teardownPeer(); setState('Camera off'); }
  else if (!pc) startPeer();
  $('offPanel').hidden = !camOnline || streaming;
  $('offlineHint').hidden = camOnline || !current.paired;
  // The line under the video: ⏹ while on, ▶ while off (remote control); record/talk/rotate/sound/full only while live.
  $('stageBar').hidden = !camOnline;
  $('stageStop').hidden = !remote;
  $('stageStop').textContent = streaming ? '⏹' : '▶';
  $('stageStop').title = streaming ? (s?.watching ? 'Stop the camera (pauses watching)' : 'Stop the camera') : (s?.watchPaused ? 'Resume (camera on, watching again)' : 'Turn the camera on');
  ['recBtn', 'talkBtn', 'rotateBtn', 'soundBtn', 'fullBtn'].forEach((id) => { $(id).hidden = !streaming && !(id === 'recBtn' && liveRec.on); });
  $('camOnBtn').hidden = !remote; $('camOnBtn').disabled = false;
  $('offHint').textContent = s?.hotStop ? '🔥 The phone got too hot (45°C+) and turned its camera off to cool down. You can turn it back on; watching resumes by itself once it cools to 40°C.'
    : s?.watchPaused ? '👁 Watching is paused. Turning the camera on resumes it.' : remote ? '' : 'Start it on the phone, or allow remote control in vhmon.';
  $('offText').textContent = s?.hotStop ? '🔥 Camera off — phone too hot' : s?.watchPaused ? 'Camera stopped (watching paused)' : 'Camera is off';
  $('remote').hidden = !camOnline || !remote;
  $('noRemote').hidden = !camOnline || !s || remote;
  if (!s) return;
  $('camOffBtn').hidden = !streaming;
  $('camOffBtn').textContent = s.watching ? '⏹ Stop camera (pause watching)' : '⏹ Stop camera';
  if (s.watching && streaming) $('remoteMsg').textContent = $('remoteMsg').textContent || '👁 Watching: the camera is analysed on the phone. Stopping it pauses watching until you turn it on again.';
  $('torchBtn').disabled = !s.hasTorch; // works with the camera off too (night light)
  $('torchBtn').title = s.hasTorch ? '' : 'This phone has no flashlight on this camera';
  const lb = lightView(s, 'back', current.cameraId, applyState), lf = lightView(s, 'front', current.cameraId, applyState);
  $('torchBtn').classList.toggle('active', lb.lit); $('torchBtn').classList.toggle('warn', lb.failed);
  $('torchBtn').textContent = lightLabel('🔦 Back light', lb, 'back');
  $('torchBtn').title = lb.needsFlip ? 'This phone can\'t use its back light while the front camera is on. Tap to switch to the back camera and turn the back light on.' : $('torchBtn').title;
  $('frontLightBtn').classList.toggle('active', lf.lit); $('frontLightBtn').classList.toggle('warn', lf.failed);
  $('frontLightBtn').textContent = lightLabel('💡 Front light', lf, 'front');
  $('frontLightBtn').title = s.frontLed ? 'Front LED' : 'No front LED: the phone screen becomes a white light';
  const lightWarn = lightProblem(s) || (lb.failed ? notLitMsg('back', s) : lf.failed ? notLitMsg('front', s) : '');
  if (lightWarn) $('remoteMsg').textContent = lightWarn;
  $('ringBtn').classList.toggle('active', s.ringing);
  $('ringBtn').textContent = s.ringing ? '🔕 Stop ring' : '🔔 Ring';
  $('flipBtn').disabled = !streaming; $('rotateBtn').disabled = !streaming;
  renderZoom(s, streaming, $('zoomOut'), $('zoomIn'), $('zoomVal'));
  $('gearBtn').hidden = !camOnline || !remote;
  if ($('gearBtn').hidden) $('gearMenu').hidden = true;
  $('flipBtn').textContent = s.facing === 'front' ? '🔄 Switch to back camera' : '🔄 Switch to front camera';
  // Which camera you're looking at, on the video itself.
  $('sideChip').hidden = !streaming;
  $('sideChip').textContent = s.facing === 'front' ? '🤳 Front camera' : '📷 Back camera';
  if (s.volume !== null && document.activeElement !== $('volume')) $('volume').value = s.volume;
  $('quality').value = s.quality;
  if (msgCtx?.cameraId === current.cameraId) renderMsg();
}

// ---------- ⏰ Messages & reminders pop-up (from ⚙ on the device page or a tile) ----------
let msgCtx = null; // { cameraId, send, state() }
function openMsg(cam, send, state) {
  msgCtx = { cameraId: cam.cameraId, send, state };
  $('msgTitle').textContent = `⏰ Messages & reminders · ${cam.name}`;
  $('msgNote').textContent = '';
  renderMsg();
  if (!$('msgDlg').open) $('msgDlg').showModal();
}
function renderMsg() { const s = msgCtx?.state(); if (!s) return; renderAlarms(s); renderVoices(s.voices); }
const msgSend = (n, v) => msgCtx?.send(n, v);
$('msgClose').onclick = () => $('msgDlg').close();
$('msgDlg').addEventListener('close', () => { msgCtx = null; });
$('msgDlg').addEventListener('click', (e) => { if (e.target === $('msgDlg')) $('msgDlg').close(); });
$('msgBtn').onclick = () => { if (!current) return; $('gearMenu').hidden = true; openMsg(current, command, () => camState); };
function renderAlarms(s) {
  const fmtNext = (t) => { if (!t) return ''; const d = Math.round((t - Date.now()) / 60000); return d < 60 ? `in ${d} min` : `in ${Math.floor(d / 60)} h ${d % 60} min`; };
  $('alarmList').replaceChildren(...(s.alarms || []).map((a) => {
    const li = document.createElement('li');
    li.innerHTML = '<span class="grow"><b></b> <span class="muted"></span></span><button class="ghost small-btn">✕</button>';
    li.querySelector('b').textContent = a.time;
    li.querySelector('.muted').textContent = [a.label, a.mode === 'ring' ? '🔔 ring' : `🗣 ${a.lang ? (LANGS[a.lang] || a.lang).split(' ')[0] : 'speak'}`, a.daily ? 'every day' : 'once', fmtNext(a.next)].filter(Boolean).join(' · ');
    li.querySelector('button').onclick = () => msgSend('alarm-remove', a.id);
    li.querySelector('button').title = 'Delete reminder';
    return li;
  }));
  $('alarmList').replaceChildren(...[...$('alarmList').children].sort((x, y) => x.querySelector('b').textContent.localeCompare(y.querySelector('b').textContent)));
  $('phoneTz').textContent = s.tz ? `(phone's time, ${s.tz})` : "(phone's local time)";
  $('alarmHint').textContent = s.alarms?.length ? '' : 'No reminders yet. Examples: 08:00 "Time to wake up", 09:00 "Take vitamin D", 10:00 "Drink a glass of water". The phone shows the message in big text and reads it aloud.';
}
// ---------- Languages: the phone speaks the chosen language; Translate uses the browser's free on-device translator ----------
const LANGS = { en: 'English', hi: 'हिंदी Hindi', mr: 'मराठी Marathi', bn: 'বাংলা Bengali', gu: 'ગુજરાતી Gujarati', pa: 'ਪੰਜਾਬੀ Punjabi',
  ta: 'தமிழ் Tamil', te: 'తెలుగు Telugu', kn: 'ಕನ್ನಡ Kannada', ml: 'മലയാളം Malayalam', ur: 'اردو Urdu' };
const savedLang = localStorage.getItem('speakLang') || 'hi';
for (const id of ['sayLang', 'alarmLang']) {
  $(id).replaceChildren(...Object.entries(LANGS).map(([k, v]) => new Option(v, k)));
  $(id).value = savedLang;
  $(id).onchange = () => { localStorage.setItem('speakLang', $(id).value); renderVoices(); };
}
function renderVoices(voices = msgCtx?.state()?.voices) {
  for (const id of ['sayLang', 'alarmLang']) for (const o of $(id).options) {
    const missing = voices && !voices.includes(o.value);
    o.textContent = LANGS[o.value] + (missing ? ' (no voice on phone)' : '');
  }
  const pick = $('sayLang').value;
  $('langHint').textContent = voices && !voices.includes(pick)
    ? `The phone has no ${LANGS[pick].split(' ').pop()} voice yet, so it will read in its default language. On the phone: Settings → General management → Text-to-speech → Google → install voice data.`
    : '';
}

async function translateInto(inputId, langId, btnId) {
  const text = $(inputId).value.trim(), target = $(langId).value;
  if (!text) return;
  const btn = $(btnId); btn.disabled = true; const label = btn.textContent; btn.textContent = 'Translating…';
  try {
    if (!('Translator' in self)) throw new Error('unsupported');
    const opts = { sourceLanguage: 'en', targetLanguage: target };
    if ((await Translator.availability(opts)) === 'unavailable') throw new Error('unsupported');
    const t = await Translator.create(opts);
    $(inputId).value = (await t.translate(text)).slice(0, 200);
    $('msgNote').textContent = 'Translated on this device. Check it, then send.';
  } catch {
    $('msgNote').textContent = `This browser can't translate here. Type the message in ${LANGS[target].split(' ').pop()} instead, e.g. with the Google keyboard (Gboard): add the language, then type "dawai le lo" → "दवाई ले लो".`;
  }
  btn.disabled = false; btn.textContent = label;
}
$('sayTranslate').onclick = () => translateInto('sayText', 'sayLang', 'sayTranslate');
$('alarmTranslate').onclick = () => translateInto('alarmLabel', 'alarmLang', 'alarmTranslate');

$('sayForm').onsubmit = (e) => {
  e.preventDefault();
  msgSend('say', { text: $('sayText').value.trim(), lang: $('sayLang').value });
  $('msgNote').textContent = 'Sent. The phone shows it and reads it aloud.'; $('sayText').value = '';
};
$('alarmForm').onsubmit = (e) => {
  e.preventDefault();
  msgSend('alarm-add', { time: $('alarmTime').value, label: $('alarmLabel').value.trim(), daily: $('alarmDaily').checked, mode: $('alarmMode').value, lang: $('alarmLang').value });
  $('alarmLabel').value = ''; $('msgNote').textContent = 'Reminder added on the phone.';
};

// The phone reports what its open camera really did with the flash, and any light error.
// A light button shows "on" only when the phone says the light is really lit. Asked but not lit: "turning on…" for a
// few seconds, then a warning. (Older vhmon doesn't report it: fall back to what was asked.)
const askedAt = new Map();
function lightView(s, which, camId, rerender) {
  const asked = which === 'back' ? !!s.torch : !!s.frontLight;
  const litField = which === 'back' ? s.backLit : s.frontLit;
  const lit = litField == null ? asked : litField;
  const key = `${camId}:${which}`;
  // This phone can't light this side's LED while the other camera streams (it learned that): offer to switch camera.
  const needsFlip = !lit && !!s.streaming && s.openSide === (which === 'back' ? 'front' : 'back')
    && (which === 'back' ? s.backWithFrontCam : s.frontWithBackCam) === false;
  if (needsFlip) { askedAt.delete(key); return { asked, lit, pending: false, failed: false, needsFlip }; }
  if (!asked || lit) { askedAt.delete(key); return { asked, lit, pending: false, failed: false }; }
  if (!askedAt.has(key)) { askedAt.set(key, Date.now()); setTimeout(rerender, 4500); }
  const failed = Date.now() - askedAt.get(key) > 4000;
  return { asked, lit, pending: !failed, failed };
}
// Remote zoom (the phone crops its sensor): steps up to what this camera allows.
const ZOOMS = [1, 1.5, 2, 3, 4, 6, 8];
function nextZoom(s, dir) {
  const cur = s.zoom || 1, max = s.maxZoom || 1;
  const steps = [...new Set([...ZOOMS.filter((z) => z < max), max])];
  return dir > 0 ? (steps.find((z) => z > cur + 0.01) ?? max) : ([...steps].reverse().find((z) => z < cur - 0.01) ?? 1);
}
function renderZoom(s, on, out, inn, val) {
  const cur = s.zoom || 1, max = s.maxZoom || 1;
  val.textContent = `${Math.round(cur * 10) / 10}×`;
  out.disabled = !on || cur <= 1.01; inn.disabled = !on || cur >= max - 0.01;
  val.title = max > 1 ? `Up to ${Math.round(max * 10) / 10}× on this camera` : 'This camera has no zoom';
}
const lightLabel = (name, v, which) => v.needsFlip ? `${name} → switch to ${which} camera`
  : `${name}: ${v.lit ? 'on' : v.pending ? 'turning on…' : v.failed ? 'not lit ⚠' : 'off'}`;
const notLitMsg = (which, s) => which === 'back'
  ? '⚠ The back light didn\'t come on.' + (s.openSide === 'front' ? ' This phone may not allow it while the front camera is on: switch to the back camera.' : '')
  : s.frontLed ? '⚠ The front light didn\'t come on.'
  : '⚠ The front light (white screen) isn\'t showing. The phone may be blocking full-screen pop-ups for vhmon: allow them in Settings → Apps → vhmon → Notifications.';

function lightProblem(s) {
  // The phone switches a light off again when it can't light it, and says why.
  const why = {
    'back-busy': '⚠ This phone can\'t use the back light while the front camera is on. Switch to the back camera, or use 💡 Front light (the screen).',
    'front-busy': '⚠ This phone can\'t use the front light while the back camera is on.',
    'back-failed': '⚠ The phone couldn\'t turn on the back light.',
    'front-failed': '⚠ The phone couldn\'t turn on the front light.',
  }[s.lightError];
  if (why) return why;
  const asked = s.openSide === 'back' ? s.torch : s.openSide === 'front' && s.frontLed ? s.frontLight : null;
  if (asked && s.lightActual === false) return `⚠ The phone didn't turn on the ${s.openSide} light while its camera is on.`;
  if (s.lightError) return `⚠ Light problem on the phone: ${s.lightError}`;
  return '';
}

function command(name, value) {
  $('remoteMsg').textContent = '';
  ws?.readyState === 1 && ws.send(JSON.stringify({ type: 'command', name, value }));
}
$('camOnBtn').onclick = () => { $('camOnBtn').disabled = true; $('offHint').textContent = 'Turning the camera on…'; command('camera', true); };
function zoomBy(dir) { if (!camState) return; const z = nextZoom(camState, dir); command('zoom', z); camState.zoom = z; applyState(); }
$('zoomIn').onclick = () => zoomBy(1);
$('zoomOut').onclick = () => zoomBy(-1);
$('camOffBtn').onclick = () => { command('camera', false); $('gearMenu').hidden = true; };
$('flipBtn').onclick = () => { command('flip'); $('gearMenu').hidden = true; };
$('gearBtn').onclick = (e) => { e.stopPropagation(); $('gearMenu').hidden = !$('gearMenu').hidden; };
// A click anywhere outside a ⚙ menu (and its ⚙ button) closes it — on the device page and on every tile.
// Capture phase, so buttons that stop propagation (⋮, ▶ …) still close it.
function closeGearMenus(e) {
  if (!e || (!e.target.closest('#gearMenu') && !e.target.closest('#gearBtn'))) {
    if (e && !$('gearMenu').hidden && stageEl.contains(e.target)) e.closedMenu = true; // that click only closes the menu
    $('gearMenu').hidden = true;
  }
  document.querySelectorAll('.tile .gear-pop:not([hidden])').forEach((pop) => {
    const tile = pop.closest('.tile');
    if (e && (pop.contains(e.target) || tile.querySelector('[data-c=gear]').contains(e.target))) return;
    pop.hidden = true;
    if (e && tile.contains(e.target)) e.closedMenu = true; // that click only closes the menu
  });
}
document.addEventListener('click', closeGearMenus, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeGearMenus(); });
// Toggle by what is really lit: not lit → (try to) turn on; lit → off. A stuck "asked" request is cleared first.
function toggleLight(send, s, which, camId) {
  const v = lightView(s || {}, which, camId, () => {}), name = which === 'back' ? 'torch' : 'frontLight';
  if (v.needsFlip) { send('flip'); return send(name, true); } // the phone handles them in order: camera, then light
  if (v.lit) return send(name, false);
  if (v.asked) { askedAt.delete(`${camId}:${which}`); send(name, false); return setTimeout(() => send(name, true), 400); }
  send(name, true);
}
$('torchBtn').onclick = () => current && toggleLight(command, camState, 'back', current.cameraId);
$('frontLightBtn').onclick = () => current && toggleLight(command, camState, 'front', current.cameraId);
$('ringBtn').onclick = () => command('ring', !camState?.ringing);
$('vibrateBtn').onclick = () => command('vibrate');
$('volume').onchange = () => command('volume', Number($('volume').value));
$('quality').onchange = () => command('quality', $('quality').value);

function teardownPeer() {
  stopRecording();
  if (micTrack) stopTalk();
  pc?.close(); pc = null;
  $('netStats').textContent = '';
}

let peerStarting = false;
async function startPeer() {
  if (peerStarting) return;
  teardownPeer();
  peerStarting = true;
  let iceServers;
  try { ({ iceServers } = await api(`/api/ice?cameraId=${current.cameraId}`)); } finally { peerStarting = false; }
  if (!current || !isStreaming() || pc) return; // things changed while we waited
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
    else if (s === 'failed') { report('webrtc-failed', `device page · ${current?.name || ''}`, 'live video connection failed; reconnecting'); setState('Reconnecting…'); setTimeout(() => { if (pc === p && isStreaming()) { pc = null; p.close(); startPeer(); } }, 1500); }
    else if (s === 'disconnected') setState('Weak network…');
  };
  watchStats(p);
  await p.setLocalDescription(await p.createOffer());
  ws.send(JSON.stringify({ type: 'signal', data: { sdp: p.localDescription } }));
}

// Phone status sent by vhmon about once a minute: battery, heat, network, location, memory, drops.
// The server only passes it on (and remembers the latest in memory); nothing is stored.
let phoneInfo = null, phoneAt = 0;
const ago = (ms) => { const m = Math.round(ms / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };
const NETWORK = { wifi: 'Wi-Fi', mobile: 'Mobile data', ethernet: 'Ethernet', none: 'No network', other: 'Other' };

function showCamInfo(i, at = Date.now()) {
  if (!i || typeof i.tempC !== 'number') return;
  phoneInfo = i; phoneAt = at;
  const up = `${Math.floor(i.uptimeMin / 60)}h ${String(i.uptimeMin % 60).padStart(2, '0')}m`;
  const hot = i.tempC >= 42 || i.thermal >= 3;
  const rows = [
    ['Battery', `${i.battery}%${i.charging ? ' ⚡ charging' : ' — not charging'}`, !i.charging && i.battery < 30],
    ['Temperature', `${i.tempC.toFixed(1)}°C${hot ? ' 🔥 hot' : ''} (max ${i.maxTempC.toFixed(1)}°C)`, hot],
    ['Network', NETWORK[i.network] || i.network || '–'],
  ];
  if (i.location) {
    const l = { lat: Number(i.location.lat), lng: Number(i.location.lng), accuracyM: Number(i.location.accuracyM) | 0, ageMin: Number(i.location.ageMin) | 0 };
    rows.push(['Location', `<a href="https://www.google.com/maps?q=${l.lat},${l.lng}" target="_blank" rel="noopener">Open in Google Maps</a> <span class="muted">±${l.accuracyM} m, ${l.ageMin < 1 ? 'now' : `${l.ageMin} min old`}</span>`, false, true]);
  } else rows.push(['Location', '<span class="muted">not shared (allow Location in vhmon setup)</span>', false, true]);
  rows.push(['Running for', up], ['App memory', `${i.pssMb} MB (max ${i.maxPssMb}), phone free ${i.availMb} MB`],
    ['Connection drops', String(i.wsDrops)], ['Device', i.device || '–']);
  const dl = $('phoneFacts');
  dl.replaceChildren(...rows.flatMap(([k, v, warn, html]) => {
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); if (html) dd.innerHTML = v; else dd.textContent = v;
    if (warn) dd.classList.add('bad-text');
    return [dt, dd];
  }));
  $('phonePanel').hidden = false;
  // Hot phone: suggest stopping the camera (⏹ Stop camera; ▶ / Turn camera on brings it back any time).
  $('hotHint').hidden = !(hot && isStreaming());
  $('phoneAge').textContent = `updated ${ago(Date.now() - phoneAt)}`;
}
setInterval(() => { if (phoneInfo && current) $('phoneAge').textContent = `updated ${ago(Date.now() - phoneAt)}`; }, 30000);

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

function renderSound() {
  const m = $('video').muted;
  Object.assign($('soundBtn'), { textContent: m ? '🔇' : '🔊', title: m ? 'Sound is off — click to hear the room' : 'Sound on — click to mute' });
}
// Sound: browsers only autoplay muted video, so the viewer taps once to hear the room.
$('soundBtn').onclick = () => {
  const v = $('video'); v.muted = !v.muted; v.play();
  renderSound();
};

// Full screen on the stage (not the bare video) so a rotated picture stays rotated.
$('fullBtn').onclick = () => toggleFullscreen($('viewer'), $('video'));
onVideoClicks(stageEl, (e) => e.closedMenu || !!e.target.closest('.grip, button, select, .gear-menu'),
  () => { if (current && camOnline && camState?.fullControl) $('stageStop').click(); },
  () => toggleFullscreen($('viewer'), $('video')));
const syncFull = () => { $('fullBtn').textContent = isFullscreen($('viewer')) ? '🗗' : '⛶'; };
document.addEventListener('fullscreenchange', syncFull); document.addEventListener('webkitfullscreenchange', syncFull);
$('rotateBtn').onclick = () => current && rotateCamera(current);

// ---------- Talk-back (two-way) ----------
const TALK_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M3 5h11a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H8l-3 3v-3H3a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/>'
  + '<path d="M18 9h3a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-1v3l-3-3h-6a1 1 0 0 1-1-1v-1"/></svg>';
async function getMic() {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    return s.getAudioTracks()[0];
  } catch { alert('Microphone permission is needed to talk.'); return null; }
}
function renderTalkBtn(b, on) {
  if (!b.firstChild) b.innerHTML = TALK_SVG;
  b.classList.toggle('talking', on);
  b.title = on ? 'Talking (two-way) — click to stop' : 'Talk (two-way: you hear them, they hear you)';
  b.setAttribute('aria-label', on ? 'Stop talking' : 'Talk');
}
async function startTalk() {
  if (!pc) return;
  const m = await getMic(); if (!m) return;
  micTrack = m;
  await audioSender.replaceTrack(micTrack).catch(() => {});
  const v = $('video'); v.muted = false; v.play().catch(() => {}); // two-way: hear the room too
  renderSound();
  renderTalkBtn($('talkBtn'), true);
}
function stopTalk() {
  audioSender?.replaceTrack(null).catch(() => {});
  micTrack?.stop(); micTrack = null;
  renderTalkBtn($('talkBtn'), false);
}
renderTalkBtn($('talkBtn'), false);
$('talkBtn').onclick = () => (micTrack ? stopTalk() : startTalk());
$('stageStop').onclick = () => (isStreaming() ? command('camera', false) : $('camOnBtn').click());

// ---------- Recording (in this browser only) ----------
const recorders = new Set();
const pickMime = () => ['video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4;codecs=avc1,mp4a', 'video/mp4']
  .find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
/** One-click recorder for a video stream; the file is saved to this device when it stops. */
function makeRecorder(getStream, getName, onChange) {
  let mr = null, chunks = [], started = 0, timer = null;
  const r = {
    get on() { return !!mr; },
    elapsed() { const s = mr ? Math.floor((Date.now() - started) / 1000) : 0; return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; },
    start() {
      const stream = getStream();
      if (!stream || !stream.getVideoTracks().length) return alert('Wait until the video is live.');
      const mimeType = pickMime();
      const m = (mr = new MediaRecorder(stream, mimeType ? { mimeType } : undefined));
      chunks = [];
      m.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      m.onstop = () => {
        const type = m.mimeType || 'video/webm', blob = new Blob(chunks, { type });
        chunks = []; if (mr === m) mr = null; recorders.delete(r); clearInterval(timer); onChange();
        if (!blob.size) return;
        const ext = type.includes('mp4') ? 'mp4' : 'webm', ts = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
        const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `${getName() || 'monitor'}-${ts}.${ext}` });
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      };
      m.start(1000); started = Date.now(); recorders.add(r);
      timer = setInterval(onChange, 500); onChange();
    },
    stop() { if (mr && mr.state !== 'inactive') mr.stop(); },
    toggle() { mr ? r.stop() : r.start(); },
  };
  return r;
}
function renderRecBtn(b, r) {
  b.classList.toggle('recording', r.on);
  b.title = r.on ? `Recording ${r.elapsed()} — click to stop and save` : 'Record';
  b.setAttribute('aria-label', r.on ? 'Stop recording' : 'Record');
}
const liveRec = makeRecorder(() => $('video').srcObject, () => current?.name, () => {
  $('recBadge').hidden = !liveRec.on; $('recTime').textContent = liveRec.elapsed(); renderRecBtn($('recBtn'), liveRec);
});
const stopRecording = () => liveRec.stop();
$('recBtn').onclick = () => liveRec.toggle();
window.addEventListener('beforeunload', (e) => { if (recorders.size) { e.preventDefault(); e.returnValue = ''; } });

// ---------- Failure reports to the admin's Monitoring page (throttled; never page content or typed text) ----------
const reported = new Map(); let reportsLeft = 20;
async function report(kind, where, detail) {
  const key = `${kind}|${where}`;
  if (reportsLeft <= 0 || Date.now() - (reported.get(key) || 0) < 60_000) return;
  reported.set(key, Date.now()); reportsLeft--;
  const tok = me ? await token().catch(() => null) : null;
  fetch('/api/client-report', { method: 'POST', keepalive: true,
    headers: { 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
    body: JSON.stringify({ kind, where: String(where).slice(0, 120), detail: String(detail || '').slice(0, 300), guest: !!guest }) }).catch(() => {});
}
window.addEventListener('error', (e) => report('js-error', `${location.pathname.split('/').length > 2 ? 'device page' : 'page'} ${(e.filename || '').split('/').pop()}:${e.lineno}`, e.message));
window.addEventListener('unhandledrejection', (e) => report('js-error', 'promise', String(e.reason?.message || e.reason).slice(0, 200)));

// ---------- 📈 Monitoring (admin) ----------
let monTimer = null, monData = null;
function closeMonitor() { clearInterval(monTimer); monTimer = null; }
async function openMonitor() {
  document.title = 'Monitoring · vhmon';
  show('monitorView');
  await loadMonitor();
  closeMonitor(); monTimer = setInterval(() => { if ($('monAuto').checked && !document.hidden) loadMonitor(); }, 10_000);
}
const dot = (st) => `<span class="mon-dot ${st}" title="${st}"></span>`;
const esc = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtUp = (sec) => (sec < 3600 ? `${Math.round(sec / 60)} min` : sec < 172800 ? `${Math.floor(sec / 3600)} h ${Math.round((sec % 3600) / 60)} min` : `${Math.round(sec / 86400)} days`);
async function loadMonitor(recheck = false) {
  try { monData = await api(`/api/admin/monitor${recheck ? '?recheck=1' : ''}`); } catch (err) { $('monMeta').textContent = err.message; return; }
  const d = monData, p = d.process;
  // Moving parts
  const procSt = p.eventLoopP99Ms > 200 || p.cpuPct > 85 ? 'warn' : 'ok';
  const parts = [
    { st: procSt, name: 'Server (Render)', lines: [`up ${fmtUp(p.uptimeSec)} · ${d.commit || 'local'} · Node ${p.node}`, `CPU ${p.cpuPct}% · memory ${p.rssMb} MB (heap ${p.heapUsedMb}/${p.heapTotalMb})`, `responsiveness: event loop p99 ${p.eventLoopP99Ms} ms · load ${p.loadAvg.join(' / ')}`] },
    ...d.deps.map((x) => ({ st: !x.ok ? 'fail' : x.note ? 'warn' : x.ms > 1500 ? 'warn' : 'ok', name: x.label,
      lines: [x.ok ? `answered in ${x.ms} ms` : `FAILING: ${x.err}`, x.note || `uptime ${x.uptimePct ?? '–'}% (last ${x.history.length} checks)`, `checked ${fmtWhen(new Date(x.at).toISOString())}`],
      spark: x.history })),
    { st: 'ok', name: 'Live connections', lines: [`${d.ws.live.phones} phones · ${d.ws.live.viewers} viewers · ${d.ws.live.guests} guests`, `push sent ${d.push.sent} · failed ${d.push.failed} · expired ${d.push.gone}`] },
  ];
  $('monParts').innerHTML = parts.map((x) => `<div class="card mon-part ${x.st}"><div class="row-between"><b>${dot(x.st)} ${esc(x.name)}</b></div>
    ${x.lines.map((l) => `<div class="muted small">${esc(l)}</div>`).join('')}
    ${x.spark ? `<div class="mon-spark">${x.spark.map((ms) => `<i class="${ms < 0 ? 'bad' : ''}" style="height:${ms < 0 ? 100 : Math.max(8, Math.min(100, ms / 15))}%"></i>`).join('')}</div>` : ''}</div>`).join('');
  // Phones
  const ph = d.phones;
  $('monPhonesSum').textContent = `${ph.filter((x) => x.live).length} online of ${ph.filter((x) => x.status !== 'idle').length} paired · ${ph.filter((x) => x.status === 'fail').length} failing · ${ph.filter((x) => x.status === 'warn').length} warnings`;
  const show = $('monPhoneShow').value;
  const shown = ph.filter((x) => show === 'all' || (show === 'online' ? x.live : x.status === 'fail' || x.status === 'warn'));
  $('monPhones').innerHTML = shown.slice(0, 200).map((x) => { const i = x.info; return `<tr class="${x.status}"><td>${dot(x.status)}</td>
    <td><b>${esc(x.name)}</b><br><span class="muted small">${esc(i?.device || '')}</span></td><td class="small">${esc(x.owner)}</td>
    <td class="small">${x.live ? `online${x.streaming ? ' · streaming' : ''}${x.watching ? ' · watching' : ''}${x.viewers ? ` · ${x.viewers} viewer${x.viewers > 1 ? 's' : ''}` : ''}` : 'offline'}</td>
    <td class="small">${i ? `${i.battery}%${i.charging ? ' ⚡' : ''}` : '–'}</td><td class="small">${i ? `${i.tempC}°C` : '–'}</td><td class="small">${esc(i?.network || '–')}</td>
    <td class="small">${i ? `${i.pssMb} MB · free ${i.availMb}` : '–'}</td><td class="small">${esc(i?.app || '–')}</td>
    <td class="small">${x.live ? 'now' : fmtWhen(x.lastSeenAt)}</td>
    <td class="small">${x.issues.map((s) => `<span class="mon-tag ${s.level}">${esc(s.text.replace(/since (\S+)/, (m, t) => `since ${fmtWhen(t)}`))}</span>`).join(' ') || '—'}</td></tr>`; }).join('')
    || `<tr><td colspan="11" class="muted">${show === 'problems' ? 'No phone problems. 🎉' : 'No devices.'}</td></tr>`;
  // Endpoints
  $('monEndpoints').innerHTML = d.endpoints.map((e) => `<tr class="${e.status}"><td>${dot(e.status === 'slow' ? 'warn' : e.status)}</td><td class="mono small">${esc(e.route)}</td>
    <td>${e.calls}</td><td class="${e.serverErrors ? 'bad-text' : ''}">${e.serverErrors}</td><td class="muted">${e.clientErrors}</td>
    <td class="small">${e.p50 ?? '–'} ms</td><td class="small">${e.p95 ?? '–'} ms</td>
    <td class="small">${e.last5xx ? `${fmtWhen(new Date(e.last5xx.at).toISOString())}: ${esc(e.last5xx.detail || e.last5xx.status)}` : '—'}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">No calls yet.</td></tr>';
  renderFailures();
  // WebSocket
  const kv = (o) => Object.entries(o).map(([k, v]) => `${esc(k)}: <b>${v}</b>`).join(' · ') || '—';
  $('monWs').innerHTML = `<div>Opened since start: ${kv(d.ws.opened)}</div><div>Refused at sign-in: ${kv(d.ws.authFailed)}</div><div class="muted">Closed (role + code): ${kv(d.ws.closes)}</div>`;
  // Overall
  const bad = parts.filter((x) => x.st === 'fail').length + ph.filter((x) => x.status === 'fail').length + d.endpoints.filter((e) => e.status === 'fail').length;
  const warn = parts.filter((x) => x.st === 'warn').length + ph.filter((x) => x.status === 'warn').length + d.endpoints.filter((e) => e.status === 'slow').length;
  Object.assign($('monOverall'), { textContent: bad ? `● ${bad} failing` : warn ? `● ${warn} warnings` : '● All good', className: `pill ${bad ? 'bad' : warn ? 'warnpill' : 'ok'}` });
  $('monMeta').textContent = `Updated ${new Date(d.now).toLocaleTimeString()}${$('monAuto').checked ? ' · refreshes every 10 s' : ''}`;
}
function renderFailures() {
  if (!monData) return;
  const k = $('monKind').value, w = $('monWho').value.trim().toLowerCase();
  const list = monData.failures.filter((f) => (!k || f.kind === k) && (!w || (f.who || '').toLowerCase().includes(w)));
  const users = new Set(monData.failures.filter((f) => f.who).map((f) => f.who));
  $('monFailSum').textContent = `${monData.failures.length} recent · ${users.size} user${users.size === 1 ? '' : 's'} affected`;
  const KN = { api: 'API', webrtc: 'Live video', ws: 'Connection', browser: 'Browser', push: 'Push', dependency: 'Dependency' };
  $('monFailures').innerHTML = list.map((f) => `<tr><td class="small" title="${new Date(f.at).toLocaleString()}">${fmtWhen(new Date(f.at).toISOString())}</td>
    <td class="small">${esc(f.who || '—')}</td><td class="small"><span class="mon-tag fail">${KN[f.kind] || esc(f.kind)}</span></td>
    <td class="small mono">${esc(f.where)}</td><td class="small">${esc(f.detail)}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No failures. 🎉</td></tr>';
}
$('monRecheck').onclick = () => loadMonitor(true);
$('monPhoneShow').onchange = () => loadMonitor();
$('monKind').onchange = renderFailures; $('monWho').oninput = renderFailures;

// ---------- 🛡 Admin (superuser only; the server checks it too) ----------
let admData = null;
const fmtWhen = (iso) => {
  if (!iso) return '—';
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  const ago = m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
  return ago;
};
async function openAdmin() {
  document.title = 'Admin · vhmon';
  show('adminView');
  await Promise.all([loadAdmin(), loadClicks()]);
}
async function loadAdmin() {
  try { admData = await api('/api/admin/overview'); } catch (err) { $('admMsg').textContent = err.message; return; }
  const t = admData.totals;
  $('admTotals').replaceChildren(...[['Users', t.users], ['Devices added', t.devices], ['Paired', t.paired], ['Live now', t.live],
    ['Streaming', t.streaming], ['Viewers now', t.viewers], ['Paused', t.paused], ['Blocked', t.blocked]].map(([k, v]) => {
    const d = document.createElement('div'); d.className = 'card adm-stat'; d.innerHTML = '<b></b><span class="muted small"></span>';
    d.querySelector('b').textContent = v; d.querySelector('span').textContent = k; return d;
  }));
  if (document.activeElement !== $('admDefault')) $('admDefault').value = admData.defaultDeviceLimit;
  renderAdminUsers();
}
function renderAdminUsers() {
  if (!admData) return;
  const q = $('admSearch').value.trim().toLowerCase();
  const rows = admData.users.filter((u) => !q || (u.email || '').toLowerCase().includes(q) || (u.handle || '').includes(q))
    .sort((a, b) => (b.lastSignInAt || '').localeCompare(a.lastSignInAt || ''));
  $('admUsers').replaceChildren(...rows.map((u) => {
    const tr = document.createElement('tr'); tr.dataset.id = u.id;
    const live = u.devices.filter((d) => d.live).length;
    const lastDev = u.devices.map((d) => d.lastSeenAt).filter(Boolean).sort().pop();
    tr.innerHTML = `<td><b class="em"></b><br><span class="muted small hd"></span></td><td class="small su"></td><td class="small ls"></td>
      <td class="small dv"></td><td class="small ld"></td>
      <td><select class="st" aria-label="Account"><option value="active">✅ Active</option><option value="paused">⏸ Paused</option><option value="blocked">⛔ Blocked</option></select></td>
      <td><label class="inline check"><input type="checkbox" class="ca"> allowed</label></td>
      <td><input type="number" class="lim" min="0" max="1000" step="1" aria-label="Device limit"></td>`;
    tr.querySelector('.em').textContent = u.email || '(no email)';
    tr.querySelector('.hd').textContent = [u.handle ? `@${u.handle}` : null, u.provider === 'google' ? 'Google' : u.provider, u.isAdmin ? '🛡 admin' : null].filter(Boolean).join(' · ');
    tr.querySelector('.su').textContent = new Date(u.createdAt).toLocaleDateString();
    tr.querySelector('.ls').textContent = fmtWhen(u.lastSignInAt);
    tr.querySelector('.ls').title = u.lastSignInAt ? new Date(u.lastSignInAt).toLocaleString() : 'never';
    tr.querySelector('.dv').textContent = `${u.devices.length} added · ${live} live`;
    tr.querySelector('.dv').title = u.devices.map((d) => `${d.name}: ${d.live ? (d.streaming ? 'live, streaming' : 'live') : d.paired ? 'offline' : 'not paired'}`).join('\n');
    tr.querySelector('.ld').textContent = live ? 'connected now' : fmtWhen(lastDev);
    const st = tr.querySelector('.st'), ca = tr.querySelector('.ca'), lim = tr.querySelector('.lim');
    st.value = u.status; ca.checked = u.canAddDevices;
    lim.value = u.deviceLimit ?? ''; lim.placeholder = u.isAdmin ? 'no limit' : `default (${admData.defaultDeviceLimit})`;
    st.disabled = u.isAdmin && u.id === me.user?.id; lim.disabled = ca.disabled = u.isAdmin;
    tr.classList.toggle('off', u.status !== 'active');
    const save = async (patch, what) => {
      try {
        await api(`/api/admin/users/${u.id}`, { method: 'PATCH', body: patch });
        Object.assign(u, patch); tr.classList.toggle('off', u.status !== 'active');
        $('admMsg').textContent = `${u.email}: ${what}.`;
      } catch (err) { $('admMsg').textContent = err.message; loadAdmin(); }
    };
    st.onchange = () => {
      if (st.value !== 'active' && !confirm(`${st.value === 'paused' ? 'Pause' : 'Block'} ${u.email}? They can't sign in, and anyone watching their devices is cut off.`)) { st.value = u.status; return; }
      save({ status: st.value }, st.value === 'active' ? 'active again, can sign in' : `${st.value}, can't sign in`);
    };
    ca.onchange = () => save({ canAddDevices: ca.checked }, ca.checked ? 'can add devices' : 'adding devices paused');
    lim.onchange = () => {
      const v = lim.value.trim() === '' ? null : Number(lim.value);
      save({ deviceLimit: v }, v === null ? `device limit back to default (${admData.defaultDeviceLimit})` : `device limit ${v}`);
    };
    return tr;
  }));
}
async function loadClicks() {
  let list = [];
  try { list = await api(`/api/admin/clicks?days=${$('admDays').value}`); } catch (err) { $('admMsg').textContent = err.message; }
  const max = list[0]?.n || 1;
  $('admClicks').replaceChildren(...list.map((c) => {
    const li = document.createElement('li');
    li.innerHTML = '<span class="nm"></span><span class="bar"><i></i></span><b></b>';
    li.querySelector('.nm').textContent = buttonName(c.button);
    li.querySelector('.nm').title = c.button;
    li.querySelector('i').style.width = `${Math.max(2, (100 * c.n) / max)}%`;
    li.querySelector('b').textContent = c.n;
    return li;
  }));
  if (!list.length) $('admClicks').innerHTML = '<li class="muted small">No clicks counted yet.</li>';
}
$('admRefresh').onclick = () => { loadAdmin(); loadClicks(); };
$('admSearch').oninput = renderAdminUsers;
$('admDays').onchange = loadClicks;
$('admDefaultForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const r = await api('/api/admin/settings', { method: 'PUT', body: { defaultDeviceLimit: Number($('admDefault').value) } });
    $('admDefaultMsg').textContent = `Saved: ${r.defaultDeviceLimit}.`; loadAdmin();
  } catch (err) { $('admDefaultMsg').textContent = err.message; }
};

// ---------- Button clicks: anonymous counts for the admin ("most clicked") ----------
// Only a stable button key (its id, or the tile/menu action) — never text the user typed, never who clicked.
const TILE_NAMES = { playstop: 'Tile ⏹/▶', rec: 'Tile ● Record', talk: 'Tile 🗨 Talk', rotate: 'Tile ⟳ Rotate', sound: 'Tile 🔇 Sound', full: 'Tile ⛶ Full screen',
  gear: 'Tile ⚙ Settings', flip: 'Tile 🔄 Switch camera', 'zoom-in': 'Tile 🔍 Zoom in', 'zoom-out': 'Tile 🔍 Zoom out', back: 'Tile 🔦 Back light',
  front: 'Tile 💡 Front light', share: 'Tile 🔗 Share link', msg: 'Tile ⏰ Messages', loc: 'Tile 📍 Location', ring: 'Tile 🔔 Ring', vibrate: 'Tile 📳 Vibrate' };
function buttonName(key) {
  const [kind, k] = key.split(':');
  if (kind === 'tile') return TILE_NAMES[k] || `Tile ${k}`;
  if (kind === 'menu') return `⋮ menu: ${k}`;
  if (kind === 'video') return k === 'click' ? 'Click on video (stop/resume)' : 'Double click on video (full screen)';
  const id = kind === 'btn' ? k : key, el = document.getElementById(id);
  const text = (el?.textContent || '').replace(/\s+/g, ' ').trim(), tip = el?.getAttribute('aria-label') || el?.title || '';
  // Icon-only buttons (⚙, ⟳…) read better with their tooltip.
  const label = (text.length > 3 ? text : [text, tip].filter(Boolean).join(' ')).slice(0, 50);
  return label || id;
}
let clickCounts = {}, clickTimer = null;
function countClick(key) {
  if (!/^[a-z][a-z0-9:_-]{0,59}$/i.test(key)) return;
  clickCounts[key] = (clickCounts[key] || 0) + 1;
  clickTimer ||= setTimeout(flushClicks, 15000);
}
function flushClicks() {
  clickTimer = null;
  if (!Object.keys(clickCounts).length) return;
  const body = JSON.stringify({ clicks: clickCounts }); clickCounts = {};
  if (!navigator.sendBeacon?.('/api/track', new Blob([body], { type: 'application/json' }))) fetch('/api/track', { method: 'POST', headers: { 'content-type': 'application/json' }, body, keepalive: true }).catch(() => {});
}
document.addEventListener('click', (e) => {
  const el = e.target.closest('button, a, [data-c], [data-act], summary');
  if (!el || el.closest('#adminView')) return; // the admin's own clicks aren't product usage
  const key = el.dataset.c ? `tile:${el.dataset.c}` : el.dataset.act ? `menu:${el.dataset.act}` : el.id ? `btn:${el.id}` : null;
  if (key) countClick(key);
}, true);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushClicks(); });

// ---------- 🔗 Share links (owner): time-limited, no account needed ----------
let shareCam = null;
const fmtLeft = (iso) => {
  const m = Math.max(0, Math.round((new Date(iso) - Date.now()) / 60000));
  return m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}` : `${Math.floor(m / 1440)} days`;
};
async function openShare(cam) {
  shareCam = cam;
  $('shareTitle').textContent = `🔗 Share · ${cam.name}`;
  $('shareNew').hidden = true; $('shareNote').textContent = ''; $('shareLabel').value = '';
  if (!$('shareDlg').open) $('shareDlg').showModal();
  await renderShares();
}
async function renderShares() {
  if (!shareCam) return;
  let list = [];
  try { list = await api(`/api/cameras/${shareCam.cameraId}/shares`); } catch (err) { $('shareNote').textContent = err.message; }
  $('shareList').replaceChildren(...list.map((l) => {
    const li = document.createElement('li');
    li.innerHTML = '<span class="grow"><b></b> <span class="muted"></span></span><button class="ghost small-btn danger-text">Revoke</button>';
    li.querySelector('b').textContent = l.label || 'Link';
    li.querySelector('.muted').textContent = `made ${new Date(l.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} · expires in ${fmtLeft(l.expiresAt)}`;
    li.querySelector('button').onclick = async () => {
      try { await api(`/api/cameras/${shareCam.cameraId}/shares/${l.id}`, { method: 'DELETE' }); $('shareNote').textContent = 'Revoked. Anyone watching with it was cut off.'; $('shareNew').hidden = true; } catch (err) { $('shareNote').textContent = err.message; }
      renderShares();
    };
    return li;
  }));
  if (!list.length) $('shareList').innerHTML = '<li class="muted small">No active links.</li>';
}
$('shareForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const r = await api(`/api/cameras/${shareCam.cameraId}/shares`, { method: 'POST', body: { hours: Number($('shareHours').value), label: $('shareLabel').value.trim() } });
    $('shareUrl').value = location.origin + r.url; $('shareNew').hidden = false;
    $('shareNote').textContent = `Link ready — works for ${fmtLeft(r.expiresAt)}. It's shown only now: copy it and send it.`;
    $('shareLabel').value = '';
    renderShares();
  } catch (err) { $('shareNote').textContent = err.message; }
};
$('shareCopy').onclick = async () => {
  $('shareUrl').select();
  try { await navigator.clipboard.writeText($('shareUrl').value); $('shareNote').textContent = 'Copied. Send it to the person you want to share with.'; }
  catch { document.execCommand?.('copy'); }
};
$('shareClose').onclick = () => $('shareDlg').close();
$('shareDlg').addEventListener('close', () => { shareCam = null; $('shareUrl').value = ''; });
$('shareDlg').addEventListener('click', (e) => { if (e.target === $('shareDlg')) $('shareDlg').close(); });
$('shareBtn').onclick = () => { if (!current) return; $('gearMenu').hidden = true; openShare(current); };

// ---------- Guest page: /s/<link> — one device, watch/listen/talk, no account ----------
let guest = null; // { t, timer }
function closeGuest() { if (!guest) return; clearInterval(guest.timer); guest.t.live.close(); $('guestTile').replaceChildren(); guest = null; }
async function openGuest(token) {
  show('guestView'); document.title = 'Shared camera · vhmon';
  $('guestName').textContent = 'Opening…'; $('guestLeft').textContent = ''; $('guestMsg').textContent = '';
  let info;
  try {
    const r = await fetch(`/api/share/${encodeURIComponent(token)}`, { cache: 'no-store' });
    info = await r.json(); if (!r.ok) throw new Error(info.error || 'This link has expired or was turned off.');
  } catch (err) { $('guestName').textContent = '🔗 Link not working'; $('guestMsg').textContent = err.message; return; }
  const expired = () => {
    closeGuest(); show('guestView');
    $('guestName').textContent = '🔗 This link has expired'; $('guestLeft').textContent = '';
    $('guestMsg').textContent = 'Ask the person who shared it for a new link.';
  };
  const cam = { cameraId: info.cameraId, name: info.name, persona: { icon: info.persona?.icon || '📷', name: '' }, paired: true, online: true,
    settings: { rotation: info.rotation }, url: null, share: token, onExpired: expired };
  const t = makeTile(cam);
  t.li.classList.add('guest');
  t.li.querySelector('b').textContent = info.name; t.li.querySelector('.avatar').textContent = cam.persona.icon;
  t.li.querySelector('.l1').textContent = 'Shared with you'; t.li.querySelector('.l2').textContent = '';
  t.li.querySelector('.big').textContent = cam.persona.icon;
  $('guestTile').replaceChildren(t.li);
  setRotation(t.live.video, info.rotation);
  $('guestName').textContent = `${cam.persona.icon} ${info.name}`;
  const tick = () => {
    if (new Date(info.expiresAt) <= new Date()) return expired();
    $('guestLeft').textContent = `Link works for ${fmtLeft(info.expiresAt)}`;
  };
  guest = { t, timer: setInterval(tick, 30000) }; tick();
  t.live.render();
}

// ---------- 📍 Location: a pop-up map with a pin where the phone is ----------
// The phone takes a fresh fix when asked ("locate") and sends it with its status. The map is OpenStreetMap
// (free, no key); the position is never stored by vhmon.
let mapFor = null; // { cameraId, asked, timer }
function openMap(cam, send, info) {
  clearTimeout(mapFor?.timer);
  mapFor = { cameraId: cam.cameraId, asked: Date.now(), send };
  $('mapTitle').textContent = `📍 ${cam.name}`;
  $('mapFrame').hidden = true; $('mapFrame').removeAttribute('src'); $('mapGoogle').hidden = true;
  $('mapWait').hidden = false; $('mapWait').textContent = 'Asking the phone where it is…'; $('mapInfo').textContent = '';
  if (info?.location) showMap(info.location, true);
  send('locate');
  // No fix after 30 s: say why it might be.
  mapFor.timer = setTimeout(() => {
    if (!mapFor || mapFor.cameraId !== cam.cameraId || !$('mapFrame').hidden) return;
    $('mapWait').textContent = 'The phone didn\'t send a location. On the phone, allow Location for vhmon (setup screen) and turn on Location in quick settings.';
  }, 30000);
  if (!$('mapDlg').open) $('mapDlg').showModal();
}
function mapInfoArrived(cameraId, info) {
  if (!mapFor || mapFor.cameraId !== cameraId || !$('mapDlg').open || !info?.location) return;
  showMap(info.location, false);
}
function showMap(loc, old) {
  const lat = Number(loc.lat), lng = Number(loc.lng), acc = Math.max(0, Number(loc.accuracyM) | 0), age = Number(loc.ageMin) | 0;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
  // Zoom to fit the accuracy: ~300 m across for a good fix, wider for a rough one.
  const half = Math.min(0.2, Math.max(0.0015, (acc * 3) / 111000));
  const bbox = [lng - half / Math.cos(lat * Math.PI / 180), lat - half, lng + half / Math.cos(lat * Math.PI / 180), lat + half].map((n) => n.toFixed(5)).join(',');
  const src = `https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&layer=mapnik&marker=${lat},${lng}`;
  if ($('mapFrame').getAttribute('src') !== src) $('mapFrame').src = src;
  $('mapFrame').hidden = false; $('mapWait').hidden = true;
  Object.assign($('mapGoogle'), { hidden: false, href: `https://www.google.com/maps?q=${lat},${lng}` });
  const when = loc.at ? new Date(Number(loc.at)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
  $('mapInfo').textContent = `${lat.toFixed(5)}, ${lng.toFixed(5)} · ±${acc} m · ${age < 1 ? 'just now' : `${age} min ago`}${when ? ` (${when})` : ''}`
    + (old ? ' · getting a fresh fix…' : '');
}
$('mapClose').onclick = () => $('mapDlg').close();
$('mapDlg').addEventListener('close', () => { clearTimeout(mapFor?.timer); mapFor = null; $('mapFrame').removeAttribute('src'); });
$('mapDlg').addEventListener('click', (e) => { if (e.target === $('mapDlg')) $('mapDlg').close(); }); // click outside
$('mapRefresh').onclick = () => {
  if (!mapFor) return;
  $('mapInfo').textContent = $('mapInfo').textContent.replace(/ · getting a fresh fix…$/, '') + ' · getting a fresh fix…';
  mapFor.send('locate');
};
$('locBtn').onclick = () => { if (!current) return; $('gearMenu').hidden = true; openMap(current, command, phoneInfo); };

// ---------- Alerts ----------
let alerts = [];
const KIND = { noise: '🔊 Loud noise', motion: '🚶 Movement', inactivity: '⏳ No movement', help: '🆘 Help button', test: '🧪 Test',
  hot: '🔥 Phone too hot', cry: '😢 Crying', scream: '😱 Screaming', glass: '💥 Glass/thud', 'help-words': '🗣 Help words', fall: '🤕 Fall', 'bed-exit': '🛏 Left bed', face: '🙂 Face' };
const when = (t) => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

async function loadAlerts(quiet = false) {
  if (!current) return;
  const cam = current, before = new Set(alerts.map((a) => a.id));
  let list;
  try { list = await api(`/api/alerts?cameraId=${cam.cameraId}`); } catch { list = quiet ? alerts : []; }
  if (current !== cam) return;
  if (quiet && list.some((a) => !a.acked_at && !before.has(a.id))) beep();
  alerts = list;
  renderAlerts();
}
function renderAlerts() {
  $('alertEmpty').hidden = alerts.length > 0;
  $('alertList').replaceChildren(...alerts.map((a) => {
    const li = document.createElement('li');
    li.className = a.acked_at ? '' : 'open';
    li.innerHTML = '<span class="grow"><b></b> <span class="muted"></span></span>';
    li.querySelector('b').textContent = KIND[a.kind] || a.kind;
    li.querySelector('.muted').textContent = `${a.message} · ${when(a.created_at)}${a.acked_at ? ' · ✓ seen' : ''}`;
    if (!a.acked_at) {
      const b = Object.assign(document.createElement('button'), { className: 'small-btn', textContent: '✓ Ack' });
      b.onclick = () => ack(a.id);
      li.append(b);
    }
    return li;
  }));
  const open = alerts.find((a) => !a.acked_at), openN = alerts.filter((a) => !a.acked_at).length;
  $('alertsLinkInfo').textContent = [openN ? `${openN} new` : alerts.length ? 'No new alerts' : 'No alerts yet',
    current?.policy ? policySummary(current.policy) : null].filter(Boolean).join(' · ');
  $('alertsLink').classList.toggle('has-open', openN > 0);
  $('alertBanner').hidden = !open || $('liveView').hidden;
  if (open) { $('alertBannerText').textContent = `${KIND[open.kind] || open.kind}: ${open.message}`; $('alertBannerAck').onclick = () => ack(open.id); }
}
function onLiveAlert(a) {
  if (!current || a.camera_id !== current.cameraId) return;
  alerts = [a, ...alerts.filter((x) => x.id !== a.id)].slice(0, 50);
  renderAlerts();
  beep();
}
function markAcked(id) { alerts = alerts.map((a) => (a.id === id ? { ...a, acked_at: a.acked_at || new Date().toISOString() } : a)); renderAlerts(); }
async function ack(id) { try { await api(`/api/alerts/${id}/ack`, { method: 'POST' }); } catch {} markAcked(id); }
function beep() {
  try {
    const ctx = new AudioContext();
    [0, 0.35, 0.7].forEach((t) => { const o = ctx.createOscillator(), g = ctx.createGain(); o.frequency.value = 988;
      g.gain.setValueAtTime(0.2, ctx.currentTime + t); g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.25);
      o.connect(g).connect(ctx.destination); o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.25); });
  } catch {}
}
$('testAlertBtn').onclick = async () => {
  try { await api(`/api/cameras/${current.cameraId}/test-alert`, { method: 'POST' }); loadAlerts(true); }
  catch (e) { alert(e.message); }
};

// ---------- Push: alerts on this phone/browser even when the page is closed ----------
const b64ToBytes = (b64) => { const p = '='.repeat((4 - (b64.length % 4)) % 4); const raw = atob((b64 + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, (c) => c.charCodeAt(0)); };
async function renderPush() {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && config?.vapidPublicKey;
  const btns = document.querySelectorAll('.push-btn'), stat = (t) => document.querySelectorAll('.push-status').forEach((e) => { e.textContent = t; });
  if (!supported) {
    btns.forEach((b) => { b.hidden = true; });
    stat(!config?.vapidPublicKey ? '' : 'This browser can\'t receive alerts. On iPhone, first add vhmon to the Home Screen.');
    return;
  }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  btns.forEach((b) => { b.hidden = !!sub && Notification.permission === 'granted'; });
  stat(sub && Notification.permission === 'granted' ? '🔔 Alerts are on for this device.'
    : Notification.permission === 'denied' ? 'Notifications are blocked for this site in your browser settings.' : 'Turn on alerts to hear about events even when this page is closed.');
}
document.querySelectorAll('.push-btn').forEach((b) => { b.onclick = turnOnPush; });
async function turnOnPush() {
  try {
    if ((await Notification.requestPermission()) !== 'granted') return renderPush();
    const reg = await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(config.vapidPublicKey) });
    await api('/api/push/subscribe', { method: 'POST', body: sub.toJSON() });
  } catch (e) { document.querySelectorAll('.push-status').forEach((el) => { el.textContent = `Could not turn on alerts: ${e.message}`; }); return; }
  renderPush();
}

// ---------- Watch policy ----------
const SENS = { low: 'only very loud', medium: 'normal', high: 'quiet sounds too' };
function policySummary(p) {
  const on = Object.entries(p.detectors).filter(([, d]) => d.on).map(([k]) => config.detectors[k]?.label || k);
  const mode = p.mode === 'watch' ? `👁 Watching ${p.schedule.always ? 'always' : `${p.schedule.from}–${p.schedule.to}`}` : 'On demand';
  return `${mode}${on.length ? ' · ' + on.join(', ') : ''}`;
}
async function renderPolicy() {
  const p = current.policy; if (!p) return;
  $('policySummary').textContent = policySummary(p);
  const f = $('policyForm');
  f.mode.value = p.mode; f.when.value = p.schedule.always ? 'always' : 'hours';
  $('pFrom').value = p.schedule.from; $('pTo').value = p.schedule.to;
  $('scheduleBox').hidden = p.mode !== 'watch';
  const d = p.detectors;
  $('detList').innerHTML = `
    <div class="det"><label class="radio"><input type="checkbox" data-det="noise" ${d.noise.on ? 'checked' : ''}> 🔊 Loud noise</label>
      <select data-k="noise.sensitivity">${Object.entries(SENS).map(([k, v]) => `<option value="${k}" ${d.noise.sensitivity === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      for <input type="number" class="n" min="1" max="30" data-k="noise.seconds" value="${d.noise.seconds}"> s</div>
    <div class="det"><label class="radio"><input type="checkbox" data-det="motion" ${d.motion.on ? 'checked' : ''}> 🚶 Movement (e.g. at night)</label></div>
    <div class="det"><label class="radio"><input type="checkbox" data-det="inactivity" ${d.inactivity.on ? 'checked' : ''}> ⏳ No movement for</label>
      <input type="number" class="n" min="5" max="1440" data-k="inactivity.minutes" value="${d.inactivity.minutes}"> minutes</div>
    <div class="det"><label class="radio"><input type="checkbox" data-det="helpButton" ${d.helpButton.on ? 'checked' : ''}> 🆘 "I need help" button on the phone</label></div>`;
  $('detSoon').textContent = Object.values(config.detectors).filter((x) => !x.ready).map((x) => x.label).join(' · ');
  $('pNotify').checked = p.actions.notify;
  $('pAck').value = p.actions.ackMessage;
  $('pCooldown').value = p.cooldownMin;
  let others = [];
  try { others = (await api('/api/cameras')).filter((c) => c.cameraId !== current.cameraId); } catch {}
  $('otherPhones').innerHTML = others.length ? '<p class="muted small-inline">On my other vhmon phones:</p>' + others.map((c) => {
    const cur = p.actions.otherPhones.find((o) => o.cameraId === c.cameraId)?.do || '';
    return `<div class="det">${c.persona.icon} ${c.name.replace(/[<>&]/g, '')} <select data-other="${c.cameraId}">
      <option value="" ${!cur ? 'selected' : ''}>do nothing</option><option value="speak" ${cur === 'speak' ? 'selected' : ''}>show + read the alert</option>
      <option value="ring" ${cur === 'ring' ? 'selected' : ''}>ring</option></select></div>`;
  }).join('') : '<p class="muted small-inline">Add another vhmon phone (e.g. in the caregiver\'s room) to have it speak or ring on alerts.</p>';
}
$('policyForm').addEventListener('change', (e) => { if (e.target.name === 'mode') $('scheduleBox').hidden = e.target.value !== 'watch'; });
$('policyForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = $('policyForm'), det = {};
  for (const el of f.querySelectorAll('[data-det]')) det[el.dataset.det] = { on: el.checked };
  for (const el of f.querySelectorAll('[data-k]')) { const [k, field] = el.dataset.k.split('.'); det[k][field] = el.type === 'number' ? Number(el.value) : el.value; }
  const body = {
    mode: f.mode.value, schedule: { always: f.when.value !== 'hours', from: $('pFrom').value, to: $('pTo').value },
    detectors: det,
    actions: { notify: $('pNotify').checked, ackMessage: $('pAck').value,
      otherPhones: [...f.querySelectorAll('[data-other]')].filter((s) => s.value).map((s) => ({ cameraId: s.dataset.other, do: s.value })) },
    cooldownMin: Number($('pCooldown').value),
  };
  $('policySave').disabled = true;
  try {
    current = { ...current, ...(await api(`/api/cameras/${current.cameraId}/policy`, { method: 'PUT', body })) };
    $('policyMsg').textContent = '✓ Saved. The phone applies it right away.';
    renderPolicy();
  } catch (err) { $('policyMsg').textContent = err.message; }
  $('policySave').disabled = false;
};

boot();
