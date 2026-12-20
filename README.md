# Old-phone monitor — Phase 1 (streaming core)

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
cd server && npm install && npm start      # http://localhost:8080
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
| `DATA_FILE` | JSON store path (step 5 moves to Supabase) |

Without the Cloudflare vars the server hands out STUN only. That works on the same network and on many
home broadbands, but often fails between mobile networks (CGNAT).

## Hosting
- **Render** Starter (`render.yaml`, region Singapore): one Node service that serves the web app and
  `/ws`. Deploy steps: [`docs/DEPLOY.md`](docs/DEPLOY.md).
- **Cloudflare TURN**: `/api/ice` calls Cloudflare's `generate-ice-servers` with `CF_TURN_KEY_ID` /
  `CF_TURN_API_TOKEN` and returns short-lived ICE servers (cached ~2.4 h, port-53 URLs removed).
- **Supabase** later for accounts (step 5), **FCM** later for waking vhmon and alerts.
- Real-network test: [`docs/NETWORK-TEST.md`](docs/NETWORK-TEST.md).

## Signaling protocol (vhmon must speak this)
WebSocket `/ws?role=camera|viewer&cameraId=…&token=…`
- server → viewer: `{type:'hello', viewerId, online}`, `{type:'camera-status', online}`, `{type:'signal', data}`
- viewer → server: `{type:'signal', data:{sdp}|{candidate}}`
- server → camera: `{type:'viewer-joined'|'viewer-left', viewerId}`, `{type:'signal', from, data}`
- camera → server: `{type:'signal', to, data}`
- camera → server: `{type:'status', info}` about once a minute and when a viewer joins (phone health:
  `tempC, maxTempC, battery, charging, pssMb, maxPssMb, availMb, thermal, uptimeMin, wsDrops, peerFails, device`)
- server → viewer: `{type:'camera-info', info}` (the camera's latest `status`)
- The viewer always makes the offer (video recvonly, audio sendrecv). The camera answers and adds its tracks.
- Close codes: 4401 unauthorized, 4409 camera opened on another device.

## Health checks
- `GET /healthz` → `ok`: process is up (Render's health check).
- `GET /healthz/full` → JSON `{status, turn, uptimeSec, camerasOnline, viewersOnline, commit}`.
  `200` when TURN works (`ok`) or isn't configured (`degraded`), `503` when TURN is configured but
  failing. Point an uptime monitor here. It reuses cached credentials, so polling doesn't hit Cloudflare.

## ICE servers
`GET /api/ice?cameraId=…` with header `x-token: <ownerToken or deviceToken>` → `{iceServers, relay}`.
Unauthenticated calls get 401, so strangers can't use our TURN bandwidth. Fetch it fresh for every
new peer connection.

## Pairing
`POST /api/cameras {name}` → `{cameraId, ownerToken, pairCode}` (code: 6 digits, 10 min, single use)
`POST /api/pair {code}` → `{cameraId, name, deviceToken}`. Re-pairing revokes the old phone.

## Tested (headless Chrome, fake camera)
Pair → live 640x480 video → talk-back audio reaches the camera → record 3 s and download .webm →
camera drops and comes back → viewer goes Offline then Live again.

## Not in Phase 1
Accounts (an owner token in localStorage stands in), QR code.
