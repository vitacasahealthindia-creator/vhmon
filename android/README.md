# vhmon: Android camera app (step 3: bare app)

Pairs with a 6-digit code, streams live video + audio over WebRTC, and plays the viewer's talk-back
through the loudspeaker. It speaks the same protocol as `web/camera.html` (see the root README).

What this bare version does **not** do yet (step 4): foreground service, running with the screen
off or the app in the background, battery-saver setup per OEM, thermal/battery guards, pause switch, FCM.
**For now the app must stay open on screen.** It keeps the screen on and dims it after 30 s
(tap to wake) so the screen doesn't heat the phone all night.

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
1. Viewer (`https://vhmon.onrender.com/`): **+ Add camera** → note the code.
2. vhmon: type the code → **Pair** → **Start camera** → allow camera and microphone.
3. The red **● STREAMING · N watching** banner is always visible while streaming, and the phone
   chimes when a viewer connects (privacy).
4. The bottom line shows phone health: battery temp (max), battery %, app memory (max), free RAM, uptime,
   connection drops, failed viewer connections, Android thermal status (0 = none … 3 = severe).
   Viewers see the same under the video ("Phone: …").

Health is also appended every minute to `Android/data/in.vitacasahealth.vhmon/files/health.csv`:
```
adb pull /sdcard/Android/data/in.vitacasahealth.vhmon/files/health.csv
```
It holds only numbers: no video, audio or images.

## Tested (emulator, Android 10, 1 GB RAM "LowEnd_A10")
Pair from the app → Start → headless Chrome viewer goes Live in < 5 s → 480p video at ~365 kbps
(~148 MB/h, direct) → talk-back audio playout starts on the phone → health line reaches the viewer
→ server killed for 6 s: vhmon reconnects by itself (1 drop counted) → Stop/Start releases and
reacquires the camera → pairing survives an app update. Not yet tested on a real phone.

## Overnight test on an old Xiaomi/MIUI phone (BRIEF step 3)
Goal: does a bare vhmon last a night (BRIEF risks 1 and 2)? How hot does it get, does memory
grow, and how often does it drop?

Before
- [ ] Note phone model, MIUI + Android version, RAM, battery health if shown, room temperature.
- [ ] **Night 1: change no battery settings.** This tells us how much step 4 must fight MIUI.
- [ ] Plug the charger in. Put the phone where it will watch (not on a pillow or blanket: heat).
- [ ] Wi-Fi on (home Wi-Fi is the normal setup).
- [ ] Open vhmon → **Start camera**. On a viewer, check it goes Live with sound and talk-back works.
- [ ] Worst case for heat: leave one viewer watching all night, e.g. a laptop on the same Wi-Fi
      (direct, so no mobile data or TURN cost). If you can't, open the viewer a few times during the night.
- [ ] Leave vhmon open on screen. Don't press Home or Back.

Morning
- [ ] Is vhmon still on screen and **Online**? If not, what's showing (home screen, "app stopped", phone rebooted)?
- [ ] Open the viewer: does it go Live? Write down the "Phone:" line (uptime, max temp, drops).
- [ ] Tap the phone to wake it and write down its health line (max memory, free RAM, thermal).
- [ ] Touch test: is the phone warm, hot, or too hot to hold? Has the battery bulged (old phones always on charge)?
- [ ] `adb pull` the `health.csv` and send it to me with the notes above.

Night 2 (only if night 1 failed): MIUI Settings → Apps → vhmon → **Autostart ON**, **Battery saver: No restrictions**,
and lock vhmon in the recent-apps screen (pull down on its card → lock icon). Repeat.
