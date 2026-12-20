# Project Brief: Old-Phone Baby & Patient Monitor (v1)
_The Android camera app is called **vhmon**._

_Replaces the earlier "FamilyMesh AI" brief. Decided with Pankaj on 2026-12-20._

## 1. Problem

A parent or caregiver can't watch a sleeping baby or a bed-bound patient 24x7, and dedicated
monitors and smart cameras cost money. Most Indian homes have an old Android phone in a drawer.
v1 turns that phone into a camera that the caregiver can watch live, from anywhere, in a browser.

## 2. What v1 is

| Part | Does | Does not |
|---|---|---|
| **vhmon** (Android camera app, on the old phone) | Pairs with a 6-digit code or QR. Streams live video + audio. Plays the viewer's talk-back voice through its speaker. Runs as a foreground service that survives screen-off and OEM battery savers. Guards heat and battery health. | Has no viewing UI. Stores no video. Records nothing. |
| **Web app** (mobile-friendly, installable PWA) | Sign-up, add a camera, live view anytime from anywhere, push-to-talk via the browser mic, **record from the viewer's side**. | Is the only place to watch. |
| **Server** (Render, any region) | Signaling (WebSocket), pairing codes, TURN relay for phones behind mobile/CGNAT networks. | Stores no video or audio. Media never touches our disk. |

### Recording
- Started and stopped by the viewer in the web app.
- Recorded in the viewer's browser (`MediaRecorder`) and downloaded to their device as a file.
- Nothing is kept on the server. Closing the tab stops the recording (the UI warns about this).

### Out of scope for v1
Alerts (cry/noise/motion), AI coordinator, Elder/Node/Hybrid roles, voice commands, calling,
WhatsApp, server-side recording, iOS camera app.

## 3. Key technical choices

- **Transport: WebRTC peer-to-peer**, one connection per viewer (fine for 1–3 viewers per camera).
  The viewer makes the offer: video `recvonly`, audio `sendrecv` (talk-back uses `replaceTrack`, so
  pressing Talk needs no renegotiation).
- **TURN is mandatory, not optional.** Jio/Airtel mobile data is behind CGNAT, so a lot of calls
  will relay. We use **Cloudflare TURN**: our server fetches short-lived credentials from Cloudflare and hands
  them to each client via `/api/ice`, so no TURN secret ever reaches a browser or phone.
  Relayed video costs bandwidth: default 480p at ~400–600 kbps, viewer can pick 720p.
- **Signaling:** Node + `ws`, JSON messages, heartbeats to drop dead sockets fast.
- **Android:** Kotlin, `org.webrtc` (libwebrtc), Camera2 capture, foreground service of type
  `camera|microphone`, wake lock, guided battery-optimisation exemption per OEM
  (Xiaomi/Realme/Oppo/Vivo/Samsung), thermal listener that drops resolution/fps and then pauses video
  if the phone overheats, "charge limit" advice for always-plugged phones.
- **Privacy (DPDP Act 2023):** we store account + camera metadata only. The camera phone shows a
  visible "streaming" indicator and plays a chime when someone connects, so people in the room know.
  Each camera has a "pause camera" switch.

## 4. Open risks to test early
1. Old phones (Android 8–10, 2–3 GB RAM) running libwebrtc for hours: heat and memory.
2. OEM battery killers stopping the service overnight.
3. TURN bandwidth cost if most sessions relay.
4. Safari/iPhone viewers: recording falls back to MP4, PWA has limits.

## 5. Hosting

| Piece | Service | When |
|---|---|---|
| Signaling server + web app (one Node service, serves `web/` and `/ws`) | **Render** Starter plan (always on, HTTPS + WebSockets included) | Now |
| TURN relay | **Cloudflare TURN** (Realtime). Server calls Cloudflare's `generate-ice-servers` API with its key and returns short-lived ICE servers from `/api/ice` | Now |
| Accounts, cameras per account, sharing | **Supabase** (Auth + Postgres) | Step 5 |
| Waking the vhmon phone, alerts | **Firebase Cloud Messaging (FCM)** | Step 4 / 7 |

Region is not a requirement. Pick the one closest to the first users.

## 6. Execution order
1. **Git repo.** Create a private repo and move this scaffold into it.
2. **Deploy + real-network test.** Deploy to Render, wire Cloudflare TURN into `/api/ice`, then
   test with the browser test camera page across real networks: Wi-Fi and mobile data, different
   carriers, and viewers in other countries (not tied to any one carrier or country; see
   `docs/NETWORK-TEST.md`). Confirm it connects, check how often it relays, and measure data per hour.
3. **Bare vhmon app.** Kotlin app that pairs, streams and plays talk-back. Leave it running
   **overnight on an old MIUI (Xiaomi) phone**, plugged in. Check it survives, heat, memory, drops.
4. **vhmon hardening.** Foreground service, battery-saver setup guide per OEM, thermal and battery
   guards, auto-reconnect on network change, pause switch, FCM to wake the app.
5. **Accounts and sharing.** Supabase sign-up/login, cameras per account, invite a second caregiver,
   QR pairing, PWA install polish.
6. **Pilot with 3–5 homes.** Real babies/patients, real old phones, collect drop and data-use stats.
7. **Alerts.** Cry/noise/motion detection on the phone, push via FCM.

**Later:** server-side recording, more viewers per camera via an SFU.

_Phase 1 (done): signaling server, 6-digit pairing, ICE endpoint, web viewer with live view,
talk-back and record + download, and a browser test camera page that stands in for vhmon._
