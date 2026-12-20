# Deploy: Render + Cloudflare TURN

Keys go **only** into the Cloudflare and Render dashboards (or your local, git-ignored `.env`).
Never paste them into a file in this repo, a commit, an issue or a chat log.

## 1. Cloudflare TURN key (≈5 min)
1. Sign in at https://dash.cloudflare.com (a free account is enough).
2. In the left menu open **Realtime** (older dashboards: **Calls**) → **TURN Server** → **Create**.
3. Name it `vhmon`, then create.
4. Cloudflare shows a **Turn Token ID** and an **API Token**. The API token is shown **once**: keep the
   page open for step 2.4, or store it in your password manager.
   - Turn Token ID → `CF_TURN_KEY_ID`
   - API Token → `CF_TURN_API_TOKEN`

Pricing: Cloudflare's free allowance covers the first TURN traffic each month; after that it's
billed per GB. Check the current numbers on the Realtime pricing page before the pilot.

## 2. Render service (≈10 min)
1. Sign in at https://dashboard.render.com with GitHub.
2. **New → Blueprint**. Connect the `vitacasahealthindia-creator/vhmon` repo (grant Render's GitHub app
   access to it if asked) and pick branch `main`.
3. Render reads `render.yaml`: one web service `vhmon`, plan **Starter**, region **Singapore**.
4. It asks for the two `sync: false` values. Paste `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN`.
5. **Apply**. The first build takes a couple of minutes. Render deploys again on every push to `main`.
6. Open `https://<your-service>.onrender.com/healthz` → should say `ok`.
7. In **Logs**, look for `monitor server on … (TURN: Cloudflare)`. If it says `STUN only`, the env vars
   are missing. If you see `TURN credentials failed: Cloudflare TURN 401`, the ID or token is wrong.
   Fix them under **Environment**, then save (Render restarts the service).

To change keys later: Render → service → **Environment**. To rotate: create a new TURN key in
Cloudflare, update Render, then delete the old key in Cloudflare.

## 3. Known limitation: pairings reset on each deploy
Cameras and pairings live in `server/data.json` on the service's local disk. Render wipes that disk
on every deploy or restart, so after a deploy you have to **add the camera and pair it again**.
This is fine for testing. Supabase (step 5) fixes it for good. A Render persistent disk would fix it
sooner, but it's a paid add-on, so it isn't enabled.

## 4. Local run with TURN (optional)
```
cp .env.example .env      # fill in the two CF_ values; .env is git-ignored
cd server && npm install && npm run dev
```
