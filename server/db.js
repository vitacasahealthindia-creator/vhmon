// Accounts + cameras in Supabase Postgres. Only this server talks to the DB, with the secret key.
// Stored: account handle, camera name/slug/persona/settings, token hashes. No video, audio or images.
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SECRET_KEY = process.env.SUPABASE_SECRET_KEY || '';        // server only, never sent anywhere
const PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || ''; // safe for browsers by design
const PAIR_CODE_TTL_MS = 10 * 60 * 1000;

// Catch the common mix-up (the public key pasted as the secret one) at startup, with a clear message.
// Never logs key values, only which kind of key was found.
function keyKind(k) {
  if (!k) return 'empty';
  if (k.startsWith('sb_secret_')) return 'secret';
  if (k.startsWith('sb_publishable_')) return 'publishable';
  if (k.startsWith('eyJ')) {
    try { const role = JSON.parse(Buffer.from(k.split('.')[1], 'base64url').toString()).role; return role === 'service_role' ? 'secret' : role === 'anon' ? 'publishable' : `jwt:${role}`; }
    catch { return 'unknown'; }
  }
  return 'unknown';
}
const keyProblem = (SECRET_KEY || PUBLISHABLE_KEY) && (
  SECRET_KEY === PUBLISHABLE_KEY ? 'SUPABASE_SECRET_KEY and SUPABASE_PUBLISHABLE_KEY have the same value'
  : keyKind(SECRET_KEY) !== 'secret' ? `SUPABASE_SECRET_KEY is ${keyKind(SECRET_KEY) === "empty" ? "empty" : `a ${keyKind(SECRET_KEY)} key`}; it must be the secret (sb_secret_… or legacy service_role) key`
  : keyKind(PUBLISHABLE_KEY) !== 'publishable' ? `SUPABASE_PUBLISHABLE_KEY is ${keyKind(PUBLISHABLE_KEY) === "empty" ? "empty" : `a ${keyKind(PUBLISHABLE_KEY)} key`}; it must be the publishable (sb_publishable_… or legacy anon) key`
  : null);
if (keyProblem) console.error(`Supabase config error: ${keyProblem}. Accounts are disabled until this is fixed.`);

const configured = !!(SUPABASE_URL && SECRET_KEY && PUBLISHABLE_KEY) && !keyProblem;
const sb = configured ? createClient(SUPABASE_URL, SECRET_KEY, { auth: { persistSession: false, autoRefreshToken: false } }) : null;

const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const newToken = () => crypto.randomBytes(24).toString('base64url');
const safeEq = (a, b) => !!a && !!b && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// Persona = who the camera watches. Sets the icon and default settings (used by vhmon in step 5).
const PERSONAS = {
  baby:    { icon: '👶', label: 'Baby',    settings: { talkVolume: 60, chime: 'soft', nightLight: false } },
  patient: { icon: '🛏️', label: 'Patient', settings: { talkVolume: 90, chime: 'normal', nightLight: false } },
  elder:   { icon: '🧓', label: 'Elder',   settings: { talkVolume: 100, chime: 'normal', nightLight: false } },
  pet:     { icon: '🐾', label: 'Pet',     settings: { talkVolume: 80, chime: 'soft', nightLight: false } },
  other:   { icon: '📷', label: 'Other',   settings: { talkVolume: 80, chime: 'normal', nightLight: false } },
};

// Handles that would clash with app routes or static files.
const RESERVED = new Set(['api', 'ws', 'vendor', 'healthz', 'camera', 'camera-html', 'app', 'www', 'admin', 'login',
  'signup', 'signin', 'logout', 'settings', 'account', 'help', 'about', 'privacy', 'terms', 'static', 'assets', 'sw', 'icon',
  'manifest', 'style', 'index', 'docs', 'support', 'vhmon', 'vitacasa', 'root', 'null', 'undefined', 'console', 'share', 'home']);

const HANDLE_RE = /^[a-z0-9][a-z0-9-]{2,29}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const slugify = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'camera';

class UserError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
const must = ({ data, error }) => { if (error) throw error; return data; };

// ---- auth: verify a Supabase access token (cached briefly so each API call isn't a round trip)
const userCache = new Map(); // token -> { user, until }
async function userFromToken(token) {
  if (!token || !sb) return null;
  const hit = userCache.get(token);
  if (hit && hit.until > Date.now()) return hit.user;
  const { data, error } = await sb.auth.getUser(token);
  const user = error ? null : data.user;
  userCache.set(token, { user, until: Date.now() + 60_000 });
  if (userCache.size > 5000) userCache.clear();
  return user;
}

// ---- profiles
const PROFILE_COLS = 'handle, is_admin, status, can_add_devices, device_limit';
async function getProfile(userId) {
  return must(await sb.from('profiles').select(PROFILE_COLS).eq('id', userId).maybeSingle());
}
// Account status is checked on every signed-in request: cache it briefly, and drop it when the admin changes it.
const profileCache = new Map();
async function getProfileCached(userId) {
  const hit = profileCache.get(userId);
  if (hit && hit.until > Date.now()) return hit.p;
  const p = await getProfile(userId);
  profileCache.set(userId, { p, until: Date.now() + 20_000 });
  return p;
}
const forgetProfile = (userId) => profileCache.delete(userId);
/**
 * A handle from the email address, no questions asked: "Pankaj.Gupta+x@gmail.com" → "pankaj-gupta".
 * Taken or reserved → add a number: pankaj-gupta2, pankaj-gupta3…
 */
async function autoHandle(userId, email) {
  let base = String(email || '').split('@')[0].split('+')[0].toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 26).replace(/-+$/, '');
  if (base.length < 3) base = base ? `${base}-user` : 'user';
  for (let n = 1; n <= 60; n++) {
    const h = n === 1 ? base : `${base}${n <= 50 ? n : crypto.randomInt(1000, 9999)}`;
    if (!HANDLE_RE.test(h) || RESERVED.has(h)) continue;
    try { return await setHandle(userId, h); } catch (e) { if (e.status !== 409) throw e; }
  }
  throw new UserError('Could not pick a handle. Please try again.');
}
async function setHandle(userId, handle) {
  handle = String(handle || '').toLowerCase().trim();
  if (!HANDLE_RE.test(handle)) throw new UserError('Handle: 3–30 characters, lowercase letters, digits and dashes.');
  if (RESERVED.has(handle)) throw new UserError('That handle is reserved. Try another.');
  const { error } = await sb.from('profiles').upsert({ id: userId, handle });
  forgetProfile(userId);
  if (error?.code === '23505') throw new UserError('That handle is taken. Try another.', 409);
  if (error) throw error;
  return { handle };
}

// ---- cameras
const COLS = 'id, owner_id, slug, name, persona_type, persona_name, settings, full_control, paired_at, created_at';
const publicCamera = (c, handle) => ({
  cameraId: c.id, name: c.name, slug: c.slug, url: handle ? `/${handle}/${c.slug}` : null,
  persona: { type: c.persona_type, name: c.persona_name || '', icon: PERSONAS[c.persona_type]?.icon || '📷' },
  settings: c.settings, fullControl: c.full_control, paired: !!c.paired_at, pairedAt: c.paired_at,
});

async function listCameras(userId) {
  return must(await sb.from('cameras').select(COLS).eq('owner_id', userId).order('created_at'));
}
async function getOwnedCamera(userId, cameraId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(cameraId))) return null;
  return must(await sb.from('cameras').select(COLS).eq('id', cameraId).eq('owner_id', userId).maybeSingle());
}
async function getCameraByPath(userId, handle, slug) {
  const p = must(await sb.from('profiles').select('id').eq('handle', String(handle).toLowerCase()).maybeSingle());
  if (!p || p.id !== userId) return null; // only the owner, for now (invites are step 8)
  return must(await sb.from('cameras').select(COLS).eq('owner_id', userId).eq('slug', String(slug).toLowerCase()).maybeSingle());
}

function cleanPersona(persona = {}) {
  const type = PERSONAS[persona.type] ? persona.type : 'other';
  return { persona_type: type, persona_name: String(persona.name || '').trim().slice(0, 60) || null };
}

async function createCamera(userId, { name, slug, persona }) {
  name = String(name || '').trim().slice(0, 60);
  if (!name) throw new UserError('Give the camera a name.');
  const p = cleanPersona(persona);
  let base = slug ? String(slug).toLowerCase() : slugify(name);
  if (!SLUG_RE.test(base)) throw new UserError('Link name: lowercase letters, digits and dashes.');
  // Explicit slug must be free; an automatic one gets -2, -3… if taken.
  for (let n = 1; n <= 50; n++) {
    const s = n === 1 ? base : `${base.slice(0, 36)}-${n}`;
    const { data, error } = await sb.from('cameras').insert({
      owner_id: userId, name, slug: s, ...p, settings: PERSONAS[p.persona_type].settings,
    }).select(COLS).single();
    if (!error) return data;
    if (error.code !== '23505') throw error;
    if (slug) throw new UserError('You already have a camera with that link name.', 409);
  }
  throw new UserError('Could not pick a link name. Try another.');
}

async function updateCamera(userId, cameraId, patch) {
  const cam = await getOwnedCamera(userId, cameraId);
  if (!cam) return null;
  const upd = {};
  if (patch.name !== undefined) {
    upd.name = String(patch.name).trim().slice(0, 60);
    if (!upd.name) throw new UserError('Give the camera a name.');
  }
  if (patch.slug !== undefined) {
    upd.slug = String(patch.slug).toLowerCase().trim();
    if (!SLUG_RE.test(upd.slug)) throw new UserError('Link name: lowercase letters, digits and dashes.');
  }
  if (patch.persona !== undefined) {
    Object.assign(upd, cleanPersona(patch.persona));
    // A new persona type brings its defaults; keep settings the user already changed for the same type.
    if (upd.persona_type !== cam.persona_type) upd.settings = { ...PERSONAS[upd.persona_type].settings, policy: cam.settings?.policy, rotation: cam.settings?.rotation };
  }
  // How viewers turn the picture (the phone can be mounted any way round): 0, 90, 180 or 270 degrees clockwise.
  if (patch.rotation !== undefined) {
    const r = Number(patch.rotation);
    if (![0, 90, 180, 270].includes(r)) throw new UserError('Rotation must be 0, 90, 180 or 270.');
    upd.settings = { ...(upd.settings || cam.settings || {}), rotation: r };
  }
  const { data, error } = await sb.from('cameras').update(upd).eq('id', cam.id).select(COLS).single();
  if (error?.code === '23505') throw new UserError('You already have a camera with that link name.', 409);
  if (error) throw error;
  return data;
}

async function deleteCamera(userId, cameraId) {
  const { data, error } = await sb.from('cameras').delete().eq('id', cameraId).eq('owner_id', userId).select('id');
  if (error) throw error;
  return data.length > 0;
}

// ---- pairing
async function newPairCode(userId, cameraId) {
  const cam = await getOwnedCamera(userId, cameraId);
  if (!cam) return null;
  await sb.from('pair_codes').delete().eq('camera_id', cam.id); // one live code per camera
  await sb.from('pair_codes').delete().lt('expires_at', new Date().toISOString()); // housekeeping
  for (let i = 0; i < 10; i++) {
    const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
    const { error } = await sb.from('pair_codes').insert({ camera_id: cam.id, code, expires_at: new Date(Date.now() + PAIR_CODE_TTL_MS).toISOString() });
    if (!error) return { code, expiresInSec: PAIR_CODE_TTL_MS / 1000 };
    if (error.code !== '23505') throw error;
  }
  throw new Error('could not allocate a pairing code');
}

/** Phone redeems a code. Re-pairing replaces (revokes) the previous phone's token. */
async function redeemPairCode(code, fullControl) {
  code = String(code || '');
  if (!/^\d{6}$/.test(code)) return null;
  const token = newToken();
  const rows = must(await sb.rpc('redeem_pair_code', { p_code: code, p_token_hash: hash(token), p_full_control: !!fullControl }));
  const cam = rows?.[0];
  if (!cam) return null;
  return { cam, deviceToken: token };
}

// ---- token checks used by /ws and /api/ice
const camCache = new Map(); // cameraId -> { cam, until }: the WS heartbeat path shouldn't hit the DB every time
async function getCamera(cameraId, { fresh = false } = {}) {
  if (!/^[0-9a-f-]{36}$/i.test(String(cameraId))) return null;
  const hit = camCache.get(cameraId);
  if (!fresh && hit && hit.until > Date.now()) return hit.cam;
  const cam = must(await sb.from('cameras').select(`${COLS}, device_token_hash`).eq('id', cameraId).maybeSingle());
  camCache.set(cameraId, { cam, until: Date.now() + 30_000 });
  return cam;
}
const forgetCamera = (cameraId) => camCache.delete(cameraId);
async function setFullControl(cameraId, value) {
  must(await sb.from('cameras').update({ full_control: !!value }).eq('id', cameraId).select('id'));
  forgetCamera(cameraId);
}
const checkDevice = (cam, token) => !!cam && safeEq(cam.device_token_hash, token && hash(token));

/** Delete the account and everything under it (devices, pairing codes, alerts, push subscriptions cascade). */
async function deleteAccount(userId) {
  const ids = (await listCameras(userId)).map((c) => c.id);
  const { error } = await sb.auth.admin.deleteUser(userId);
  if (error) throw error;
  ids.forEach(forgetCamera);
  userCache.clear();
  return ids;
}

// ---- watch policy, alerts, push subscriptions
async function setPolicy(userId, cameraId, policy) {
  const cam = await getOwnedCamera(userId, cameraId);
  if (!cam) return null;
  const settings = { ...(cam.settings || {}), policy };
  const data = must(await sb.from('cameras').update({ settings }).eq('id', cam.id).select(COLS).single());
  forgetCamera(cam.id);
  return data;
}

async function addAlert(cam, kind, message) {
  return must(await sb.from('alerts').insert({ camera_id: cam.id, owner_id: cam.owner_id, kind, message })
    .select('id, camera_id, kind, message, created_at, acked_at').single());
}
async function listAlerts(userId, cameraId, limit = 50) {
  let q = sb.from('alerts').select('id, camera_id, kind, message, created_at, acked_at').eq('owner_id', userId)
    .order('created_at', { ascending: false }).limit(limit);
  if (cameraId) q = q.eq('camera_id', cameraId);
  return must(await q);
}
async function openAlertCounts(userId) {
  const rows = must(await sb.from('alerts').select('camera_id').eq('owner_id', userId).is('acked_at', null).limit(1000));
  return rows.reduce((m, r) => ((m[r.camera_id] = (m[r.camera_id] || 0) + 1), m), {});
}
async function ackAlert(userId, alertId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(alertId))) return null;
  const rows = must(await sb.from('alerts').update({ acked_at: new Date().toISOString(), acked_by: userId })
    .eq('id', alertId).eq('owner_id', userId).is('acked_at', null).select('id, camera_id, kind, message, created_at, acked_at'));
  return rows[0] || null;
}

async function savePushSubscription(userId, sub, userAgent) {
  const endpoint = String(sub?.endpoint || '');
  const p256dh = String(sub?.keys?.p256dh || ''), auth = String(sub?.keys?.auth || '');
  if (!/^https:\/\/.{10,2000}$/.test(endpoint) || !p256dh || !auth || p256dh.length > 200 || auth.length > 100) throw new UserError('Invalid push subscription.');
  must(await sb.from('push_subscriptions').upsert({ user_id: userId, endpoint, p256dh, auth, user_agent: String(userAgent || '').slice(0, 200) }, { onConflict: 'endpoint' }));
}
async function deletePushSubscription(userId, endpoint) {
  must(await sb.from('push_subscriptions').delete().eq('user_id', userId).eq('endpoint', String(endpoint || '')));
}
const pushSubscriptionsOf = async (userId) => must(await sb.from('push_subscriptions').select('endpoint, p256dh, auth').eq('user_id', userId));
const dropPushEndpoint = async (endpoint) => { await sb.from('push_subscriptions').delete().eq('endpoint', endpoint); };

// ---- share links: time-limited, no account; only the hash of the secret is stored ----
const SHARE_COLS = 'id, camera_id, label, created_at, expires_at';
async function createShare(cam, hours, label) {
  const token = newToken();
  const row = must(await sb.from('share_links').insert({
    camera_id: cam.id, owner_id: cam.owner_id, token_hash: hash(token), label: label || null,
    expires_at: new Date(Date.now() + hours * 3600_000).toISOString(),
  }).select(SHARE_COLS).single());
  return { ...row, token };
}
async function listShares(ownerId, cameraId) {
  return must(await sb.from('share_links').select(SHARE_COLS).eq('owner_id', ownerId).eq('camera_id', cameraId)
    .is('revoked_at', null).gt('expires_at', new Date().toISOString()).order('created_at', { ascending: false }));
}
async function revokeShare(ownerId, cameraId, shareId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(shareId))) return null;
  return must(await sb.from('share_links').update({ revoked_at: new Date().toISOString() })
    .eq('id', shareId).eq('owner_id', ownerId).eq('camera_id', cameraId).is('revoked_at', null).select(SHARE_COLS).maybeSingle());
}
/** A live (not expired, not revoked) share link for this secret, or null. */
async function shareFromToken(token) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(String(token))) return null;
  const row = must(await sb.from('share_links').select(SHARE_COLS + ', revoked_at').eq('token_hash', hash(token)).maybeSingle());
  if (!row || row.revoked_at || new Date(row.expires_at) <= new Date()) return null;
  return row;
}

// ---- admin ----
async function getSetting(key, fallback) {
  const r = must(await sb.from('app_settings').select('value').eq('key', key).maybeSingle());
  return r ? r.value : fallback;
}
async function setSetting(key, value) {
  must(await sb.from('app_settings').upsert({ key, value, updated_at: new Date().toISOString() }));
}
async function touchCamera(cameraId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(cameraId))) return;
  must(await sb.from('cameras').update({ last_seen_at: new Date().toISOString() }).eq('id', cameraId));
}
/** Everyone, with their profile and devices (for the admin page). */
async function adminUsers() {
  const users = [];
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await sb.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    users.push(...data.users);
    if (data.users.length < 1000) break;
  }
  const profiles = must(await sb.from('profiles').select('id, ' + PROFILE_COLS));
  const cams = must(await sb.from('cameras').select('id, owner_id, name, slug, paired_at, last_seen_at, created_at'));
  const pById = new Map(profiles.map((p) => [p.id, p]));
  return users.map((u) => ({ user: u, profile: pById.get(u.id) || null, cameras: cams.filter((c) => c.owner_id === u.id) }));
}
/** Pause/block/unblock, device switch and limit. Pause and block also stop sign-in (Supabase ban). */
async function adminUpdateUser(userId, { status, canAddDevices, deviceLimit }) {
  const { data: u, error } = await sb.auth.admin.getUserById(userId);
  if (error || !u?.user) throw new UserError('User not found.', 404);
  if (!(await getProfile(userId))) await autoHandle(userId, u.user.email); // never signed in to the web yet
  const patch = {};
  if (status !== undefined) {
    if (!['active', 'paused', 'blocked'].includes(status)) throw new UserError('Unknown status.');
    patch.status = status;
  }
  if (canAddDevices !== undefined) patch.can_add_devices = canAddDevices === true;
  if (deviceLimit !== undefined) {
    if (deviceLimit !== null && !(Number.isInteger(deviceLimit) && deviceLimit >= 0 && deviceLimit <= 1000)) throw new UserError('Device limit: a whole number 0–1000 (or empty for the default).');
    patch.device_limit = deviceLimit;
  }
  if (Object.keys(patch).length) must(await sb.from('profiles').update(patch).eq('id', userId));
  if (status !== undefined) {
    const r = await sb.auth.admin.updateUserById(userId, { ban_duration: status === 'active' ? 'none' : '876000h' });
    if (r.error) throw r.error;
  }
  forgetProfile(userId);
  return getProfile(userId);
}
async function trackClicks(day, counts) {
  for (const [button, n] of Object.entries(counts)) {
    const { error } = await sb.rpc('track_clicks', { p_day: day, p_button: button, p_n: n });
    if (error) throw error;
  }
}
async function topClicks(days) {
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  const rows = must(await sb.from('ui_clicks').select('button, n').gte('day', since));
  const sum = new Map();
  for (const r of rows) sum.set(r.button, (sum.get(r.button) || 0) + r.n);
  return [...sum].map(([button, n]) => ({ button, n })).sort((a, b) => b.n - a.n);
}

/** Keep a copy of the phone's reminders in the account, so a reinstalled/replaced phone gets them back. */
async function saveAlarmsBackup(cameraId, alarms) {
  const cam = await getCamera(cameraId, { fresh: true });
  if (!cam) return;
  must(await sb.from('cameras').update({ settings: { ...(cam.settings || {}), alarmsBackup: alarms } }).eq('id', cameraId));
  forgetCamera(cameraId);
}

// Health checks for the monitoring page.
async function pingDb() { must(await sb.from('app_settings').select('key').limit(1)); }
async function pingAuth() { const { error } = await sb.auth.admin.listUsers({ page: 1, perPage: 1 }); if (error) throw error; }

module.exports = {
  pingDb, pingAuth, saveAlarmsBackup,
  getProfileCached, forgetProfile, getSetting, setSetting, touchCamera, adminUsers, adminUpdateUser, trackClicks, topClicks,
  createShare, listShares, revokeShare, shareFromToken, autoHandle,
  deleteAccount, setPolicy, addAlert, listAlerts, openAlertCounts, ackAlert,
  savePushSubscription, deletePushSubscription, pushSubscriptionsOf, dropPushEndpoint,
  configured, keyProblem, PUBLISHABLE_KEY, SUPABASE_URL, PERSONAS, UserError,
  userFromToken, getProfile, setHandle,
  listCameras, getOwnedCamera, getCameraByPath, createCamera, updateCamera, deleteCamera, publicCamera,
  newPairCode, redeemPairCode, getCamera, forgetCamera, setFullControl, checkDevice,
};
