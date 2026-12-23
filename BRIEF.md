# Project Brief: Old-Phone Baby & Patient Monitor (v1)
_The Android camera app is called **vhmon**._

_Replaces the earlier "FamilyMesh AI" brief. Decided with Pankaj on 2026-12-20._
_Updated 2026-12-20: accounts, a URL per camera, personas and full remote control come before the
overnight test (§2, §3, §6)._
_Updated 2026-12-21: vhmon is always on and fully controlled from the web (no consent question, no off
switch, no Start/Flip on the phone); reminders and messages to the phone (§2)._

## 1. Problem

A parent or caregiver can't watch a sleeping baby or a bed-bound patient 24x7, and dedicated
monitors and smart cameras cost money. Most Indian homes have an old Android phone in a drawer.
v1 turns that phone into a camera that the caregiver can watch live, from anywhere, in a browser.

## 2. What v1 is

| Part | Does | Does not |
|---|---|---|
| **vhmon** (Android camera app, on the old phone) | First-run setup asks for **all permissions up front** (camera, mic, notifications, Do Not Disturb access for ringing, battery-optimisation exemption; flashlight and vibrate need no prompt). Pairs to a camera in the user's account with a 6-digit code or QR; the pairing screen states that the account gets full remote control. **Always on**: stays connected in a foreground service with the camera off until the web turns it on (there is no off switch, Start or Flip on the phone). Streams live video + audio, plays talk-back, obeys the web app's commands, shows and reads out reminders. Survives screen-off and OEM battery savers. Guards heat and battery health. | Has no viewing UI. Stores no video. Records nothing. |
| **Web app** (mobile-friendly, installable PWA) | **Every user registers first** (email + password or Google). An account holds **many cameras**, each with **its own URL** `/<handle>/<camera-slug>` and a **persona** (who is watched). Live view anytime from anywhere, push-to-talk, **record from the viewer's side**. **Turn the camera on/off remotely** (only from here), flip, flashlight (also as a night light with the camera off), ring, vibrate, speaker volume, video quality; **messages and reminders** to the phone. | Is the only place to watch. |
| **Server** (Render, any region) | Signaling (WebSocket), pairing codes, TURN relay for phones behind mobile/CGNAT networks. | Stores no video or audio. Media never touches our disk. |

### Recording
- Started and stopped by the viewer in the web app.
- Recorded in the viewer's browser (`MediaRecorder`) and downloaded to their device as a file.
- Nothing is kept on the server. Closing the tab stops the recording (the UI warns about this).

### Web app structure (SaaS, decided 2026-12-21)
- `/` public home page (what vhmon does, use cases, how it works, privacy) with Sign in / Create account — also when
  signed in (then the header shows **Console** · 👤 Profile · Sign out). The **console** is `/<handle>` (the devices grid);
  `/account` is the **Profile** (name, email, sign-in method, member since; Google name/photo come from the sign-in, nothing
  extra is stored). Anyone can set or change a password there — Google users too, then email + password also works. Every page has a support footer: WhatsApp +91 72592 55869 and vitacasahealthindia@gmail.com.
- `/privacy`: the privacy policy (plain page, no sign-in; the Play listing's privacy URL), linked from every footer.
- **Re-pair** (app reinstalled or phone replaced): ⋮ → 📲 Re-pair phone, Manage → Re-pair, or the "phone is offline"
  hint on the device page give a code; the same device keeps its name, link, persona, alert settings/history, rotation,
  share links — and its **reminders**, which the account backs up (`settings.alarmsBackup`) and a fresh install restores once.
- `/admin`: **superuser only** (`profiles.is_admin`, set in the database). All users with sign-up date, last sign-in,
  devices added / live now, each device's last connection; **pause** or **block** an account (both stop sign-in via a
  Supabase ban and cut open sessions, live views and share links; pause = temporary, block = long-term); per user
  **pause adding devices** and a **device limit**; the **default device limit** (1, changeable) applies to everyone
  without their own; admins have no limit; existing devices are never removed. **Most clicked buttons**: anonymous
  counts per button per day (no user, device or URL recorded).
- `/admin/monitor`: **Monitoring** (superuser). Every moving part — server (uptime, CPU, memory, event-loop delay),
  database, sign-in service, TURN relay, web push (checked every minute, TURN every 5) with latency and uptime; live
  connections; every phone (online/streaming/viewers, battery, temperature, network, memory, app version, last seen,
  problems: offline, hot, low battery, not charging, failed viewer connections); every API endpoint (calls, server/client
  errors, p50/p95, last error); and **failures by user** (server errors, live-video failures, browser errors, push).
  Browsers report their own failures (throttled; no page content). In memory: resets when the server restarts.
- `/s/<link>`: a **share link** for one device, made from ⚙ or ⋮ (1 h … 30 days, optional label, revocable). No account
  needed: watch, listen, two-way talk, turn the camera on — nothing else (no stop, settings, alerts, battery, location,
  reminders). Only a hash is stored; guests are cut off at expiry or revoke.
- `/login`, `/signup`; any number of users. `/<handle>` is each user's bookmarkable home: their devices as a
  YouTube-style grid (16:9 tile, status chip, battery, ⋮ menu per device: watch, alerts & settings, edit, pair a new
  phone, copy link, delete). Tiles play live (muted) by themselves when the device is watching or its camera is
  on; ▶ on a tile turns the camera on and plays it in place; each tile has Front/Back camera, 🔦 back light and 💡 front light
  (front LED, or the phone's screen as a white light; both lights can be on together), ⏹ stop and ⟳ rotate (90° steps; all buttons sit in one line under the video so nothing covers the picture — ⏹/▶, ● record (one click, saved to the viewer's device), two-way talk, ⟳, sound, ⛶ and ⚙; switch camera, 🔍 zoom, lights, quality, 🔗 share link, ⏰ messages & reminders (pop-up), 📍 location (pop-up OpenStreetMap with a pin; the phone takes a fresh fix when asked, nothing stored), ring, vibrate sit under ⚙; one click on the video stops/resumes, a double click toggles full screen, the device name opens its page; rotation is
  saved per device, so a phone can be mounted any way round). Choices stick: the phone remembers camera side, zoom (per side), quality,
  lights and on/off across app restarts and reboots (a camera stopped from the web stays stopped; one that was on comes back on);
  rotation is saved in the account and the video size in the browser, so refreshes keep everything. `/<handle>/<device>` is the device page (live);
  `/<handle>/<device>/alerts` holds that device's alerts and all its alert/watch settings (push opens it). `/account` has account details,
  sign out and **delete account** (all data). A bookmarked private link signs in first, then returns to it.

### Accounts, camera URLs, personas
- Sign-up is web-only: email + password, or Google. The **handle** comes from the email automatically (`pankaj.gupta@…` →
  `pankaj-gupta`; taken or reserved → `pankaj-gupta2`); there is no "pick a handle" step.
- Each camera has a **slug** (e.g. `babys-room`), so its URL is `/<handle>/<slug>`. The slug is set when
  the camera is added and changes only if the owner edits it. Renaming the camera doesn't change the link.
  A link always requires sign-in as the owner (or, later, an invited caregiver).
- **Persona** = who the camera watches: Baby / Patient / Elder / Pet / Other, plus their name.
  It sets the camera's icon and sensible defaults (e.g. talk volume, night light, later alert sensitivity).
  No photo, because we store no images.

### Full remote control
- **Always on for every vhmon camera** (decided 2026-12-21): no consent question and no switch on the
  phone. The pairing screen tells whoever pairs the phone what the account can do. The camera can only be
  started from the web; the phone can still stop it from its notification.
- Commands: camera on/off, flip, flashlight (night light), ring (loud, even on silent/DND), vibrate,
  speaker volume, video quality.
- **Messages and reminders:** type a message and send it now, or schedule it (e.g. 08:00 "Time to wake up",
  09:00 "Take vitamin D", 10:00 "Drink water"; once or every day). At that time the phone shows it full screen
  in big text, even when locked, and reads it aloud (or rings like an alarm). Times are the phone's local time.
- **Languages:** each message/reminder has a spoken language (English, Hindi, Marathi, Bengali, Gujarati,
  Punjabi, Tamil, Telugu, Kannada, Malayalam, Urdu), read by the phone's own text-to-speech; the web marks
  languages the phone has no voice for. Translation is free-first (decided 2026-12-21): the browser's
  on-device translator where available, otherwise the user types in that language. A paid translation
  API can be added later.
- Messages close after 30 s; if the screen was off when one arrived, vhmon turns it off again (optional
  "lock screen" device-admin right asked during setup).
- A camera turned on from the web turns itself off 2 minutes after the last viewer leaves.
- **Phone status for the owner:** battery, charging, temperature, network (Wi-Fi/mobile), uptime, and the
  phone's location (only if allowed during setup) with a Google Maps link. Passed through live to the
  signed-in owner; the server keeps only the latest reading in memory and never stores it.
- **Not optional, whoever starts the camera:** the phone shows its "streaming" notification and banner
  whenever video is on, so people in the room can always see it. **No sound** when the camera starts or someone
  connects/reconnects (decided 2026-12-22: a beep wakes a sleeping baby, patient or pet). Only messages and
  reminders you send chime before they're read aloud.

### Watch policy and alerts (decided 2026-12-21)
- Per camera, from the web: **On demand** (default: camera off until switched on) or **Watch the patient**
  (camera + mic stay on, always or between set hours in the phone's time).
- **All watching runs on the phone.** Only the alert ("loud noise at 02:14") reaches the server; no video,
  audio or images. The phone's notification says "👁 Watching".
- Detectors now: loud noise (sensitivity + seconds), movement, no movement for N minutes, and a big
  "I need help" button for the patient (screen + notification). Next, with on-device AI models: crying,
  screaming, glass breaking/thud, help words (Hindi/English), fall detection, leaving the bed, faces.
- Actions: push notification to the owner's phones/browsers (free web push) + banner on open pages;
  show + speak, or ring, on another vhmon phone in the account; a message the patient's phone says when an
  alert is acknowledged; cooldown.
- **Phase 1 alert channel = push notifications only** (decided 2026-12-21). Web push to the viewer's browser/PWA;
  on Android, Chrome delivers it through FCM, so no Firebase project or native viewer app is needed. SMS, email and
  calls are parked for later (paid providers).
- Alerts are stored as metadata (kind, message, time, acknowledged) for the history.

### Out of scope for v1
AI coordinator, Elder/Node/Hybrid roles, voice commands, calling,
WhatsApp, server-side recording, iOS camera app.

## 3. Key technical choices

- **Transport: WebRTC peer-to-peer**, one connection per viewer (fine for 1–3 viewers per camera).
  The viewer makes the offer: video `recvonly`, audio `sendrecv` (talk-back uses `replaceTrack`, so
  pressing Talk needs no renegotiation).
- **TURN is mandatory, not optional.** Jio/Airtel mobile data is behind CGNAT, so a lot of calls
  will relay. We use **Cloudflare TURN**: our server fetches short-lived credentials from Cloudflare and hands
  them to each client via `/api/ice`, so no TURN secret ever reaches a browser or phone.
  Relayed video costs bandwidth: default 480p at ~400–600 kbps, viewer can pick 720p.
- **Signaling:** Node + `ws`, JSON messages, heartbeats to drop dead sockets fast. Remote commands
  travel on the same socket (`{type:'command'}` viewer → server → camera).
- **Accounts:** Supabase Auth (email + Google). The browser signs in with Supabase and sends its access
  token to our server, which checks it. **Only our server talks to Postgres** (service-role key, server-side
  only). Every table has row-level security on with no policies, so the browser can't read the DB directly.
  Pairing codes live in Postgres too, so deploys no longer wipe cameras or codes.
- **Android:** Kotlin, `org.webrtc` (libwebrtc), our own Camera2 capturer (needed to drive the
  flashlight while streaming), a foreground service of type `camera|microphone` started during setup and
  kept running (signaling stays connected, camera opens on command), wake lock, guided battery-optimisation exemption per OEM
  (Xiaomi/Realme/Oppo/Vivo/Samsung), thermal listener that drops resolution/fps and then pauses video
  if the phone overheats, "charge limit" advice for always-plugged phones. **Heat cut-off (built):** at 45°C battery
  temperature (or Android's critical thermal status) the phone turns its camera, mic, lights and watching off by itself
  and sends a "🔥 Phone too hot" alert; the web shows "Camera off — phone too hot". The web user can turn it back on
  (it won't cut off again in the same hot spell); watching resumes by itself once the phone cools to 40°C. An ordinary
  app cannot power the phone off. ⏹/▶ on the web stop and start the camera at any time to save battery and heat.
- **Privacy (DPDP Act 2023):** we store account + camera metadata (name, slug, persona) only. Phone status
  and location are relayed live to the owner, never stored. The camera
  phone shows a visible "streaming" indicator whenever someone is watching or the camera is
  switched on remotely (silently — no chime), so people in the room can see it. A remotely started camera can be
  stopped there from the notification.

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
| Accounts, cameras per account, sharing | **Supabase** (Auth + Postgres, free tier) | Step 4 |
| Waking the vhmon phone, alerts | **Firebase Cloud Messaging (FCM)** | Step 7 / 10 |

Region is not a requirement. Pick the one closest to the first users.

## 6. Execution order
1. **Git repo.** Create a private repo and move this scaffold into it.
2. **Deploy + real-network test.** Deploy to Render, wire Cloudflare TURN into `/api/ice`, then
   test with the browser test camera page across real networks: Wi-Fi and mobile data, different
   carriers, and viewers in other countries (not tied to any one carrier or country; see
   `docs/NETWORK-TEST.md`). Confirm it connects, check how often it relays, and measure data per hour.
3. **Bare vhmon app.** Kotlin app that pairs, streams and plays talk-back. _(Done; runs on an
   emulator and a Galaxy S9+.)_
4. **Accounts + camera URLs + personas.** Supabase sign-up/login (email + Google), handles, many
   cameras per account at `/<handle>/<slug>`, persona per camera, pairing from the account. Data
   survives deploys.
5. **vhmon always-on + full remote control.** Setup wizard (all permissions up front, full-control
   consent), foreground service that stays connected with the camera off, own Camera2 capturer;
   web control panel: camera on/off, flip, flashlight, ring, vibrate, volume, quality; phone status
   (battery, network, location) on the web.
6. **Overnight + network test on the real design.** Galaxy S9+ and an old MIUI (Xiaomi) phone,
   screen off, plugged in: survival, heat, memory, drops. Plus `docs/NETWORK-TEST.md`.
7. **vhmon hardening.** Battery-saver setup guide per OEM, thermal and battery guards, auto-reconnect
   on network change, start after reboot, FCM to wake the app if the OS killed it.
8. **Sharing.** Invite a second caregiver, QR pairing, PWA install polish.
9. **Pilot with 3–5 homes.** Real babies/patients, real old phones, collect drop and data-use stats.
10. **Alerts, stage 2.** On-device AI detectors (crying, screaming, help words, falls, bed exit, faces);
    SMS/email/call actions. _(Stage 1, the watch policy + alert pipeline, was pulled forward and is built.)_

**Later:** server-side recording, more viewers per camera via an SFU.

_Phase 1 (done): signaling server, 6-digit pairing, ICE endpoint, web viewer with live view,
talk-back and record + download, and a browser test camera page that stands in for vhmon._
