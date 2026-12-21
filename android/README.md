# vhmon: Android camera app (step 5: always-on + remote control)

Turns an old Android phone into a camera for a vhmon web account. It is **always on**: it stays connected
in the background with the camera **off** (standby), and everything is controlled from the web:
- camera on/off and flip
- light, ring, vibrate, volume and quality
- messages and reminders

The phone has no Start/Flip buttons, no off switch and no consent question; the pairing screen says what
the account can do. Streams video + audio over WebRTC and plays talk-back on the loudspeaker.
It speaks the protocol in the root README.

| Piece | File |
|---|---|
| Setup (all permissions up front), pairing with the full-control question, status screen | `MainActivity.kt` |
| Foreground service: keeps running with the screen off; notification "ready" / "● Streaming" | `VhmonService.kt` |
| Signaling, camera on/off, viewers, remote commands, state | `Streamer.kt` |
| Camera2 capture with flashlight, flip, 480p/720p | `TorchCamera.kt` |
| Ring (even on silent), vibrate, talk-back volume, chime | `PhoneActions.kt` |
| Reminders scheduled from the web (exact alarms, phone's local time) | `Alarms.kt` |
| Full-screen big-text reminder over the lock screen + text-to-speech in the chosen language; closes after 30 s | `Reminder.kt` |
| Optional "lock screen" right: screen off again 30 s after a message woke the phone | `ScreenOff.kt` |
| Phone status: battery, heat, memory, network, location; `health.csv` | `Health.kt` |
| On-device watching from the web's policy: loud noise, movement, no movement; raises alerts | `Watcher.kt` |

Not yet (step 7): per-OEM battery-saver guide, thermal/battery guards, start after reboot, FCM wake-up.

## Build
Needs JDK 17 and the Android SDK (Android Studio installs both).
```
cd android
./gradlew assembleDebug        # → app/build/outputs/apk/debug/app-debug.apk (~20 MB)
```
Or open the `android/` folder in Android Studio and press Run.

- Default server: `https://vhmon.onrender.com` (editable on the pairing screen, e.g.
  `http://<laptop-ip>:8080` for a local server; debug builds allow plain http).
- App ID `in.vitacasahealth.vhmon` (code package stays `app.vhmon`).
- Android 8+ (minSdk 26), ARM only (`armeabi-v7a`, `arm64-v8a`).
- WebRTC: `io.getstream:stream-webrtc-android` (prebuilt libwebrtc, `org.webrtc` API, Apache-2.0).
  Google stopped publishing official Android builds.
- No signing key yet. Debug builds use the local debug key. A release key will live outside git
  (`*.jks`, `keystore.properties` are git-ignored).

## Install on a phone
- **USB:** enable Developer options + USB debugging, then `adb install -r app/build/outputs/apk/debug/app-debug.apk`.
  On Xiaomi/MIUI, also turn on **Install via USB** in Developer options (it asks for a Mi account).
- **No cable:** copy the APK to the phone (Drive, WhatsApp to yourself, etc.), open it, and allow
  "Install unknown apps" for that app when asked.

## Use
1. **Setup** (first run): tap **Allow all**. It asks, in order:
   - camera + microphone (required) and notifications (Android 13+, required)
   - location (optional: shows where the phone is on the web)
   - Do Not Disturb access (optional: "Ring" is heard on silent)
   - "always run in background" (recommended)
   - Alarms on Android 12+ (recommended), so reminders ring on time
   - "Turn the screen off after messages" (optional device-admin right that can only lock the screen;
     Unpair gives it back)

   Flashlight and vibration need no permission.
2. **Pair:** on the web, **+ Add camera**, then type the code here and tap **Pair**. The screen states that the
   account can watch and control this phone. There is no question; full control is always on.
3. **Status screen:**
   - camera name and connection state
   - the red **● STREAMING** banner and a preview while the camera is on
   - the phone health line
   - **Unpair**

   Everything else is done from the web.
4. Leave it plugged in. You can lock the screen or switch apps; vhmon keeps running.

Privacy: whenever the camera is on, the phone shows a "● Streaming" notification plus a red banner, and
chimes when video starts and when a viewer connects. The notification has a **Camera off** button. A camera turned on from the web turns itself off 2 minutes after the
last viewer leaves.

Health is also appended every minute to `Android/data/in.vitacasahealth.vhmon/files/health.csv`:
```
adb pull /sdcard/Android/data/in.vitacasahealth.vhmon/files/health.csv
```
It holds only numbers: no video, audio, images or location.

## Tested (emulator, Android 10, 1 GB RAM "LowEnd_A10"; 29/29 end-to-end checks)
- Setup's **Allow all** walks through the camera/mic/location prompts, then DND access, then the battery
  prompt. Continue unlocks when the required items are granted.
- Pairing asks for full control. With the **screen off**, "Turn camera on" on the web goes Live.
- The notification switches from ready to Streaming.
- Ring/stop, vibrate, volume, 720p (720×1280), flip to front, and camera off all work from the web.
- The phone's switch off → the web loses control, a forced command is refused, and the account is updated.
  Turning it back on asks again.
- Start on the phone → the web goes Live.
- A remote-started camera turned itself off 121 s after the viewer left.
- Phone status shows on the web: battery, Wi-Fi, and location with a Maps link.

Not tested yet: the flashlight (the emulator has none), and a real phone overnight.

## Overnight test (BRIEF step 6): Galaxy S9+ and an old Xiaomi/MIUI phone
Goal: does a bare vhmon last a night (BRIEF risks 1 and 2)? How hot does it get, does memory
grow, and how often does it drop?

Before
- [ ] Note phone model, MIUI + Android version, RAM, battery health if shown, room temperature.
- [ ] **Night 1: change no battery settings.** This tells us how much step 4 must fight MIUI.
- [ ] Plug the charger in. Put the phone where it will watch (not on a pillow or blanket: heat).
- [ ] Wi-Fi on (home Wi-Fi is the normal setup).
- [ ] Open vhmon, finish setup and pairing (allow full control). On a viewer, turn the camera on and check
      Live, sound and Talk. Then **lock the phone's screen**: it must keep streaming.
- [ ] Worst case for heat: leave one viewer watching all night, e.g. a laptop on the same Wi-Fi
      (direct, so no mobile data or TURN cost). If you can't, open the viewer a few times during the night.
- [ ] Lock the screen and leave it.

Morning
- [ ] Is vhmon still on screen and **Online**? If not, what's showing (home screen, "app stopped", phone rebooted)?
- [ ] Open the viewer: does it go Live? Write down the "Phone:" line (uptime, max temp, drops).
- [ ] Tap the phone to wake it and write down its health line (max memory, free RAM, thermal).
- [ ] Touch test: is the phone warm, hot, or too hot to hold? Has the battery bulged (old phones always on charge)?
- [ ] `adb pull` the `health.csv` and send it to me with the notes above.

Night 2 (only if night 1 failed): MIUI Settings → Apps → vhmon → **Autostart ON**, **Battery saver: No restrictions**,
and lock vhmon in the recent-apps screen (pull down on its card → lock icon). Repeat.
