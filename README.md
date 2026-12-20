# Old-phone monitor — Phase 1 (streaming core)

See `BRIEF.md` for the v1 scope.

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
| Var | Meaning |
|---|---|
| `PORT` | default 8080 |
| `TURN_URLS` | comma list, e.g. `turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349` |
| `TURN_SECRET` | coturn `static-auth-secret` (`use-auth-secret` mode) |
| `STUN_URLS` | default Google STUN |
| `DATA_FILE` | JSON store path (Phase 2 moves to Postgres) |

Without TURN it works on the same network and on many home broadbands, but often fails between
mobile networks (CGNAT).

## Hosting plan (agreed, not wired up yet)
- **Render** Starter: runs this Node server, which serves the web app and the `/ws` signaling.
- **Cloudflare TURN**: `/api/ice` will call Cloudflare's `generate-ice-servers` API with
  `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` (server-side only) and return short-lived ICE servers.
  Today `/api/ice` uses the coturn-style `TURN_URLS` / `TURN_SECRET`; this is swapped in step 2.
- **Supabase** later for accounts (step 5), **FCM** later for waking vhmon and alerts.

See `BRIEF.md` §6 for the execution order.

## Signaling protocol (vhmon must speak this)
WebSocket `/ws?role=camera|viewer&cameraId=…&token=…`
- server → viewer: `{type:'hello', viewerId, online}`, `{type:'camera-status', online}`, `{type:'signal', data}`
- viewer → server: `{type:'signal', data:{sdp}|{candidate}}`
- server → camera: `{type:'viewer-joined'|'viewer-left', viewerId}`, `{type:'signal', from, data}`
- camera → server: `{type:'signal', to, data}`
- The viewer always makes the offer (video recvonly, audio sendrecv). The camera answers and adds its tracks.
- Close codes: 4401 unauthorized, 4409 camera opened on another device.

## Pairing
`POST /api/cameras {name}` → `{cameraId, ownerToken, pairCode}` (code: 6 digits, 10 min, single use)
`POST /api/pair {code}` → `{cameraId, name, deviceToken}`. Re-pairing revokes the old phone.

## Tested (headless Chrome, fake camera)
Pair → live 640x480 video → talk-back audio reaches the camera → record 3 s and download .webm →
camera drops and comes back → viewer goes Offline then Live again.

## Not in Phase 1
Accounts (an owner token in localStorage stands in), QR code, TURN deployment, vhmon (Android app).
