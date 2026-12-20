// Tiny JSON-file store for Phase 1. Phase 2 swaps this for Postgres.
// Only camera metadata and token hashes are stored: no video, audio or images.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
let db = { cameras: {} };
try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { /* first run */ }
const save = () => fs.writeFileSync(FILE, JSON.stringify(db, null, 2));

const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const token = () => crypto.randomBytes(24).toString('base64url');
const safeEq = (a, b) => !!a && !!b && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

module.exports = {
  createCamera(name) {
    const ownerToken = token();
    const camera = { id: crypto.randomUUID(), name, ownerTokenHash: hash(ownerToken), deviceTokenHash: null, createdAt: Date.now() };
    db.cameras[camera.id] = camera;
    save();
    return { camera, ownerToken };
  },
  issueDeviceToken(id) {
    const t = token();
    db.cameras[id].deviceTokenHash = hash(t); // re-pairing revokes the old phone
    save();
    return t;
  },
  getCamera: (id) => db.cameras[id],
  checkOwner: (id, t) => safeEq(db.cameras[id]?.ownerTokenHash, t && hash(t)),
  checkDevice: (id, t) => safeEq(db.cameras[id]?.deviceTokenHash, t && hash(t)),
};
