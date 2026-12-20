# Real-network test

Goal (BRIEF §6 step 2): the camera and viewer connect over any network, Wi-Fi or mobile data, any
carrier, any country. We also want to know how often calls relay through TURN and how much data an hour
uses.

Video and audio never pass through Render. Render only does signaling, so its region only affects how
fast a call connects. Relayed media goes through the Cloudflare TURN site nearest each person.

The viewer's live screen shows a stats line under the buttons, for example:
`RELAY (TURN) udp/relay→srflx · 520 kbps · 31.4 MB · ~230 MB/h`
- **RELAY (TURN)** = media goes through Cloudflare (costs TURN bandwidth). **DIRECT** = peer-to-peer.
- The protocol (`udp`/`tcp`) and candidate types (`host`, `srflx`, `relay`) show which path won.
- MB and MB/h count both directions for this connection (video in + audio both ways).

## Before you start
- [ ] Render deploy is green, `/healthz` says `ok`, and the log says `(TURN: Cloudflare)` (see `DEPLOY.md`).
- [ ] Camera phone: Chrome updated, charger plugged in. Viewer: any phone or laptop browser.
- [ ] For every run, note the camera network and the viewer network: Wi-Fi or mobile, carrier/ISP, country,
      4G/5G. Also note the device and browser (include at least one iPhone Safari viewer, BRIEF risk 4).
- [ ] For mobile-data runs, note each phone's data-usage figure at the start.

## Basic run (repeat it for each row of the matrix below)
1. [ ] Viewer: open `https://<service>.onrender.com/` → **+ Add camera** → name it → note the 6-digit code.
   (Pair once; later runs reuse it. After a Render deploy you must pair again, see `DEPLOY.md` §3.)
2. [ ] Camera phone: open `https://<service>.onrender.com/camera.html` → enter the code → allow camera + mic → **Start**.
3. [ ] Viewer: the camera shows **● online** → **Watch**. The pill turns **Live**. Note how long it took.
4. [ ] Write down the stats line: RELAY or DIRECT, udp or tcp.
5. [ ] **Tap for sound**: you hear the room.
6. [ ] Hold **Talk** and speak: the camera phone plays it. Check how bad the echo is.
7. [ ] The camera phone chimes when the viewer connects.
8. [ ] **Record** ~30 s → **Stop** → the file downloads and plays back with sound.

## Network matrix
Change one side at a time. Use a VPN on the viewer for the "other country" rows if no one abroad can help;
better still, have a friend or relative abroad open the viewer.

| # | Camera network | Viewer network | Expect |
|---|---|---|---|
| A | Home Wi-Fi | Same home Wi-Fi | DIRECT |
| B | Home Wi-Fi | Mobile data, same country | either |
| C | Mobile data | Different mobile carrier, same country | often RELAY (CGNAT) |
| D | Mobile data | Same carrier | either |
| E | Home Wi-Fi | Wi-Fi or mobile in **another country** | either; check the time to Live |
| F | Mobile data | **Another country** | likely RELAY |
| G | Any | Strict network (office/hotel/airport Wi-Fi) | RELAY over tcp/`turns` |

## Data per hour
1. [ ] Take one RELAY row (C or F) and one DIRECT row (A) and run each for **60 minutes**. Keep the
   camera's screen on: the browser camera page stops when the screen turns off. That's a limit of the
   test page, which vhmon replaces.
2. [ ] Every 15 min, write down the stats line (kbps, MB, MB/h).
3. [ ] At the end, compare the phones' data-usage figures with the start. Check Cloudflare dash →
   Realtime → TURN → usage for the relayed run.

## Recovery
1. [ ] Camera: turn its network off for 20 s, then on. The viewer shows Offline / Reconnecting, then **Live** again within ~30 s.
2. [ ] Same on the viewer. It reconnects by itself, without a reload.
3. [ ] Camera switches Wi-Fi → mobile data mid-stream (walk out of Wi-Fi range). Note whether and when it recovers.
4. [ ] Flip the camera (front/back) during a live view. The video keeps playing.
5. [ ] Lock the viewer's screen for 2 min, then unlock. Note whether it resumes on its own.

## Results to send back
| Row | Camera (net, carrier, country) | Viewer (net, carrier, country, browser) | Time to Live | RELAY/DIRECT, udp/tcp | Avg kbps | MB/h | Notes (echo, freezes, heat) |
|---|---|---|---|---|---|---|---|
| A | | | | | | | |
| B | | | | | | | |
| C | | | | | | | |
| … | | | | | | | |

If something fails, open `chrome://webrtc-internals` in another tab on the viewer before connecting,
and save a dump (Create dump) for the failing run.
