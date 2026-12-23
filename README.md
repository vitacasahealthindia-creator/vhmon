# vhmon: old-phone baby & patient monitor

See `BRIEF.md` for the v1 scope.

## Layout
| Folder | What |
|---|---|
| `server/` | Node signaling server + `/api/*`, serves `web/` |
| `web/` | Viewer PWA (`/`) and the browser test camera (`/camera.html`) |
| `android/` | **vhmon**, the Android camera app (Kotlin). See [`android/README.md`](android/README.md) |
| `docs/` | Deploy steps, network test checklist |

## Run
```
supabase start                              # local Supabase (Docker); applies supabase/migrations
cp .env.example .env                        # fill SUPABASE_* from `supabase status -o env`
cd server && npm install && npm run dev     # http://localhost:8080
```
- Viewer web app: `http://localhost:8080/`
- Test camera (stands in for vhmon, the Android app): `http://localhost:8080/camera.html`

Browsers allow camera/mic only on `https` or `localhost`. To try with a real old phone on the same
Wi-Fi, put the server behind HTTPS (for example `cloudflared tunnel --url http://localhost:8080`)
and open `/camera.html` on the phone in Chrome.

## Config (env)
Set these on the host (Render dashboard) or in a local `.env` (git-ignored; see `.env.example`).
**Never commit keys.** `npm run dev` in `server/` loads `../.env`.

| Var | Meaning |
|---|---|
| `PORT` | default 8080 |
| `CF_TURN_KEY_ID` | Cloudflare TURN key ID (server-side only) |
| `CF_TURN_API_TOKEN` | Cloudflare TURN API token (server-side only) |
| `TURN_TTL_SEC` | lifetime of issued TURN credentials, default 86400 |
| `STUN_URLS` | fallback STUN when TURN is off, default Google STUN |
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_PUBLISHABLE_KEY` | Supabase publishable key (given to browsers; RLS blocks it from our tables) |
| `SUPABASE_SECRET_KEY` | Supabase secret key (**server only**, bypasses RLS) |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | web push keys (`npx web-push generate-vapid-keys`); private key server only |
| `VAPID_SUBJECT` | optional contact for push services, e.g. `mailto:you@example.com` |

Without the Cloudflare vars the server hands out STUN only. That works on the same network and on many
home broadbands, but often fails between mobile networks (CGNAT).

## Hosting
- **Render** Starter (`render.yaml`, region Singapore): one Node service that serves the web app and
  `/ws`. Deploy steps: [`docs/DEPLOY.md`](docs/DEPLOY.md).
- **Cloudflare TURN**: `/api/ice` calls Cloudflare's `generate-ice-servers` with `CF_TURN_KEY_ID` /
  `CF_TURN_API_TOKEN` and returns short-lived ICE servers (cached ~2.4 h, port-53 URLs removed).
- **Supabase** for accounts and cameras (Auth + Postgres). **FCM** later for waking vhmon and alerts.
- Real-network test: [`docs/NETWORK-TEST.md`](docs/NETWORK-TEST.md).

## Web routes
`/` public home · `/login` · `/signup` · `/account` · `/<handle>` (a user's devices) · `/<handle>/<slug>` (a device, live) · `/<handle>/<slug>/alerts` (that device's alerts and alert settings; push notifications open it).
The server serves `web/index.html` for all of them; `web/app.js` routes on the client. `DELETE /api/me` deletes
the account and everything under it.

## Accounts and camera URLs
Users sign up in the web app (Supabase Auth: email + password or Google) and pick a **handle**. Each
camera lives at `/<handle>/<slug>` and has a **persona** (who it watches: baby, patient, elder, pet, other).
Only the server touches Postgres (`server/db.js`). The schema is in `supabase/migrations/`.

API (browser sends `Authorization: Bearer <Supabase access token>`):
| Call | Does |
|---|---|
| `GET /api/config` | Supabase URL + publishable key + personas (public) |
| `GET /api/me` · `PUT /api/me/handle {handle}` | account; the first `GET` sets the handle from the email (suffix 2, 3… if taken); set once |
| `GET/POST /api/cameras/:id/shares {hours: 1·6·24·72·168·720, label}` · `DELETE …/shares/:shareId` | share links (secret shown once as `/s/<token>`; only its hash is stored, table `share_links`) |
| `GET /api/admin/overview` · `PATCH /api/admin/users/:id {status, canAddDevices, deviceLimit}` · `PUT /api/admin/settings {defaultDeviceLimit}` · `GET /api/admin/clicks?days=` | superuser only (`profiles.is_admin`); others get 404 |
| `GET /api/admin/monitor[?recheck=1]` | superuser: process stats, dependency checks, endpoints, phones, WebSocket stats, recent failures (`server/monitor.js`, in memory) |
| `POST /api/client-report {kind, where, detail}` (auth optional) | browsers report JS errors and failed live connections for the Monitoring page |
| `POST /api/track {clicks:{key:n}}` (no auth) | anonymous button-click counts, saved per day in `ui_clicks` |
| `GET /api/share/:token` (no auth) | a guest's view of a live link: camera name, icon, rotation, expiry. Guests then use `/ws` with `{type:'auth', share}` and `/api/ice` with `x-share`; they may only send `camera: true` and get a trimmed state (no info, alerts, reminders) |
| `GET /api/cameras` · `POST /api/cameras {name, slug?, persona:{type,name}}` | list (with `online`, `streaming`, `phone:{battery, charging, tempC, network, at}`) / add (returns a `pairCode`) |
| `GET /api/cameras/by-path/:handle/:slug` · `GET/PATCH/DELETE /api/cameras/:id` | one camera (PATCH: name, slug, persona, rotation 0/90/180/270) |
| `POST /api/cameras/:id/pair-code` | new code to pair or re-pair a phone |

## Watch policy and alerts
- `PUT /api/cameras/:id/policy` with `{mode:'on-demand'|'watch', schedule:{always, from, to}, detectors:{noise:{on,
  sensitivity, seconds}, motion:{on}, inactivity:{on, minutes}, helpButton:{on}}, actions:{notify, otherPhones:[{cameraId,
  do:'speak'|'ring'}], ackMessage}, cooldownMin}`. It's cleaned by `server/policy.js`, stored in `cameras.settings.policy`
  and pushed to the phone in `config.policy`. Cameras come back with `policy` and `openAlerts`.
- phone → server: `{type:'alert', kind, message}` (`noise`, `motion`, `inactivity`, `help`, …). The server stores it
  (`alerts` table: metadata only), sends `{type:'alert', alert}` to open pages, web push to the owner's devices,
  and speak/ring commands to the owner's other phones.
- `GET /api/alerts?cameraId=…`, `POST /api/alerts/:id/ack` (→ `{type:'alert-ack', id}`, and the phone says the
  policy's `ackMessage`), `POST /api/cameras/:id/test-alert`.
- Web push: `POST|DELETE /api/push/subscribe` with the browser's PushSubscription. Needs `VAPID_PUBLIC_KEY` /
  `VAPID_PRIVATE_KEY` (and optional `VAPID_SUBJECT`) on the server.

## Pairing (the phone)
`POST /api/pair {code, fullControl?}` → `{cameraId, name, persona, settings, fullControl, deviceToken}`.
Codes: 6 digits, 10 min, single use, stored in Postgres. Re-pairing revokes the old phone (its socket is
closed with 4401).

## Signaling protocol (vhmon must speak this)
- Camera: WebSocket `/ws?role=camera&cameraId=…&token=<deviceToken>`
- Viewer: WebSocket `/ws?role=viewer&cameraId=…`, then the first message must be
  `{type:'auth', token:<Supabase access token>}` (kept out of URLs and logs). Only the camera's owner gets in.
- server → viewer: `{type:'hello', viewerId, online}`, `{type:'camera-status', online}`, `{type:'signal', data}`
- viewer → server: `{type:'signal', data:{sdp}|{candidate}}`
- server → camera: `{type:'viewer-joined'|'viewer-left', viewerId}`, `{type:'signal', from, data}`
- camera → server: `{type:'signal', to, data}`
- camera → server: `{type:'status', info}` about once a minute and when a viewer joins (phone health:
  `tempC, maxTempC, battery, charging, pssMb, maxPssMb, availMb, thermal, uptimeMin, wsDrops, peerFails, device`)
- server → viewer: `{type:'camera-info', info, at}` (the camera's latest `status`; also sent on join). `info` may
  include `network` and `location {lat, lng, accuracyM, ageMin}`. Kept in server memory only, never stored.
- camera → server: `{type:'state', state:{streaming, fullControl, torch, hasTorch, backLit, frontLit, ringing, facing, volume, quality, zoom, maxZoom, hotStop,
  startedBy}}` whenever it changes. The server relays it as `{type:'camera-state', state}`; `hello` and
  `camera-status` carry the last one (`null` = an older phone: treat online as streaming). The phone's
  `fullControl` is written to the account.
- viewer → server: `{type:'command', name, value}` with `camera` true/false, `flip`, `torch` true/false, `ring`
  true/false, `vibrate`, `locate` (fresh GPS/network fix, sent back in the next `camera-info`), `volume` 0–100, `quality` '480p'/'720p', `zoom` 1–20 (the phone caps it to its camera, max 8×), `say` {text}, `alarm-add`
  {time:'HH:MM' (phone's local time), label: message ≤200, daily, mode:'speak'|'ring', lang}, `alarm-remove` id.
  The phone keeps facing, zoom (per side), quality, lights, camera on/off and a watch pause in SharedPreferences `vhmon-view`,
  so they survive app restarts. Reminders are also backed up in the account (`cameras.settings.alarmsBackup`, saved only
  when the phone reports `alarmsReady`) and restored once by a fresh install after (re-)pairing. `StartReceiver` starts vhmon again by itself after a reboot (`BOOT_COMPLETED`) and
  after an app update (`MY_PACKAGE_REPLACED`); if Android refuses, a "tap to start" notification appears; a watch pause ends only when a *changed* policy arrives (reconnects resend the same one).
  `say` and `alarm-add` take `lang` (e.g. 'hi'): the voice the phone speaks in.
  `state` includes `alarms:[{id, time, label, daily, mode, lang, next}]`, `tz` (the phone's time zone) and
  `voices` (language codes the phone has a text-to-speech voice for). Forwarded to the phone as
  `{type:'command', name, value, from}` only if the account and the phone both allow full control; otherwise
  the viewer gets `{type:'command-error', name, error}`.
- server → camera: `{type:'config', name, persona, settings, fullControl}` on connect and after the owner edits the camera.
- The viewer offers only while `state.streaming` is true. vhmon ignores offers while its camera is off.
- The viewer always makes the offer (video recvonly, audio sendrecv). The camera answers and adds its tracks.
- Close codes: 4401 unauthorized (or the phone was re-paired / camera deleted), 4404 camera deleted (viewer),
  4409 camera opened on another device.

## Health checks
- `GET /healthz` → `ok`: process is up (Render's health check).
- `GET /healthz/full` → JSON `{status, turn, database, uptimeSec, camerasOnline, viewersOnline, commit}`.
  `200` when TURN and the database work (`ok`) or one isn't configured (`degraded`), `503` when either
  is configured but failing. Point an uptime monitor here. It reuses cached credentials, so polling doesn't hit Cloudflare.

## ICE servers
`GET /api/ice?cameraId=…` with either `x-token: <deviceToken>` (phone) or `Authorization: Bearer <access
token>` (owner) → `{iceServers, relay}`. Anyone else gets 401, so strangers can't use our TURN bandwidth.
Fetch it fresh for every new peer connection.

## Tested (headless Chrome, fake camera)
Pair → live 640x480 video → talk-back audio reaches the camera → record 3 s and download .webm →
camera drops and comes back → viewer goes Offline then Live again.

## Not in Phase 1
Accounts (an owner token in localStorage stands in), QR code.
