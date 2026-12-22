// Watch policy per camera (stored in cameras.settings.policy): what vhmon watches on the phone and what
// happens when it raises an alert. All detection runs on the phone; the server only routes alerts.

const DETECTORS = {
  // Built now
  noise:      { label: 'Loud noise', ready: true },
  motion:     { label: 'Movement', ready: true },
  inactivity: { label: 'No movement for a while', ready: true },
  helpButton: { label: '"I need help" button on the phone', ready: true },
  // Coming next (need on-device AI models)
  cry:        { label: 'Crying', ready: false },
  scream:     { label: 'Screaming / shouting', ready: false },
  glass:      { label: 'Glass breaking / loud thud', ready: false },
  helpWords:  { label: 'Help words ("help", "bachao", "madad")', ready: false },
  fall:       { label: 'Fall detection', ready: false },
  bedExit:    { label: 'Leaving the bed', ready: false },
  face:       { label: 'Faces (presence / stranger)', ready: false },
};

const SENSITIVITY = ['low', 'medium', 'high'];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

// Sensible starting points per persona (the owner can change everything).
function defaultPolicy(persona = 'other') {
  const p = {
    mode: 'on-demand', // 'on-demand' = camera off until switched on; 'watch' = watch continuously
    schedule: { always: true, from: '21:00', to: '07:00' },
    detectors: {
      noise: { on: false, sensitivity: 'medium', seconds: 3 },
      motion: { on: false },
      inactivity: { on: false, minutes: 120 },
      helpButton: { on: false },
    },
    actions: { notify: true, otherPhones: [], ackMessage: '' },
    cooldownMin: 5,
  };
  if (persona === 'baby') p.detectors.noise.on = true;
  if (persona === 'patient' || persona === 'elder') {
    p.detectors.helpButton.on = true;
    p.detectors.noise.on = true;
    p.detectors.inactivity.on = true;
    p.actions.ackMessage = 'Help is coming.';
  }
  if (persona === 'pet') p.detectors.noise.on = true;
  return p;
}

const bool = (v, d) => (typeof v === 'boolean' ? v : d);
const int = (v, lo, hi, d) => (Number.isInteger(v) && v >= lo && v <= hi ? v : d);
const str = (v, max, d = '') => (typeof v === 'string' ? v.trim().slice(0, max) : d);

/** Clean a policy coming from the web; anything unknown or out of range falls back to defaults. */
// ownCameraIds: when saving, other-phone targets must be the owner's cameras. null = already checked (reading back).
function cleanPolicy(input, persona, ownCameraIds = null) {
  const d = defaultPolicy(persona);
  const i = input && typeof input === 'object' ? input : {};
  const det = i.detectors && typeof i.detectors === 'object' ? i.detectors : {};
  const sch = i.schedule && typeof i.schedule === 'object' ? i.schedule : {};
  const act = i.actions && typeof i.actions === 'object' ? i.actions : {};
  return {
    mode: i.mode === 'watch' ? 'watch' : 'on-demand',
    schedule: {
      always: bool(sch.always, true),
      from: TIME.test(sch.from) ? sch.from : d.schedule.from,
      to: TIME.test(sch.to) ? sch.to : d.schedule.to,
    },
    detectors: {
      noise: {
        on: bool(det.noise?.on, d.detectors.noise.on),
        sensitivity: SENSITIVITY.includes(det.noise?.sensitivity) ? det.noise.sensitivity : 'medium',
        seconds: int(det.noise?.seconds, 1, 30, 3),
      },
      motion: { on: bool(det.motion?.on, d.detectors.motion.on) },
      inactivity: { on: bool(det.inactivity?.on, d.detectors.inactivity.on), minutes: int(det.inactivity?.minutes, 5, 24 * 60, 120) },
      helpButton: { on: bool(det.helpButton?.on, d.detectors.helpButton.on) },
    },
    actions: {
      notify: bool(act.notify, true),
      // Another vhmon phone in the same account shows + speaks the alert, or rings.
      otherPhones: (Array.isArray(act.otherPhones) ? act.otherPhones : [])
        .filter((o) => o && typeof o.cameraId === 'string' && (!ownCameraIds || ownCameraIds.includes(o.cameraId)) && (o.do === 'speak' || o.do === 'ring'))
        .slice(0, 10).map((o) => ({ cameraId: o.cameraId, do: o.do })),
      ackMessage: str(act.ackMessage, 200),
    },
    cooldownMin: int(i.cooldownMin, 1, 120, 5),
  };
}

const policyOf = (cam) => (cam?.settings?.policy ? cleanPolicy(cam.settings.policy, cam.persona_type) : defaultPolicy(cam?.persona_type));

// What the phone may report.
const ALERT_KINDS = ['noise', 'motion', 'inactivity', 'help', 'cry', 'scream', 'glass', 'help-words', 'fall', 'bed-exit', 'face', 'hot', 'test'];

module.exports = { DETECTORS, defaultPolicy, cleanPolicy, policyOf, ALERT_KINDS };
