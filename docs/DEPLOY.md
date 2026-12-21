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

## 1b. Supabase (accounts) (≈15 min)
1. https://supabase.com → sign in → **New project** `vhmon`, region **Mumbai (ap-south-1)** (or closest
   to your users). Keep the database password in your password manager.
2. **SQL Editor → New query**: paste all of `supabase/migrations/20261220000000_accounts.sql` → **Run**.
   (Or with the CLI: `supabase link --project-ref <ref>` then `supabase db push`.)
3. **Project Settings → API Keys**: copy
   - Project URL → `SUPABASE_URL` (e.g. `https://abcd.supabase.co`)
   - **Publishable** key (`sb_publishable_…`) → `SUPABASE_PUBLISHABLE_KEY` (safe in browsers by design)
   - **Secret** key (`sb_secret_…`) → `SUPABASE_SECRET_KEY` (**server only**. It bypasses all security;
     never in the repo, never in the web app)
4. **Authentication → URL Configuration**: Site URL `https://vhmon.onrender.com`; Redirect URLs add
   `https://vhmon.onrender.com/**` (and `http://localhost:8080/**` for local runs).
5. **Google sign-in**: Google Cloud Console → APIs & Services → **OAuth consent screen** (External, app
   name vhmon) → **Credentials → Create OAuth client ID → Web application**, Authorized redirect URI =
   the callback URL shown in Supabase under **Authentication → Sign In / Providers → Google**. Paste the
   Client ID + Secret there and enable Google.
6. Email sign-up: Supabase's built-in email sender is rate-limited (a few emails per hour) and meant for
   testing. Before the pilot, set a custom SMTP under **Authentication → Emails** (may be a paid service;
   we'll decide then).

## 2. Render service (≈10 min)
1. Sign in at https://dashboard.render.com with GitHub.
2. **New → Blueprint**. Connect the `vitacasahealthindia-creator/vhmon` repo (grant Render's GitHub app
   access to it if asked) and pick branch `main`.
3. Render reads `render.yaml`: one web service `vhmon`, plan **Starter**, region **Singapore**.
4. It asks for the `sync: false` values: `CF_TURN_KEY_ID`, `CF_TURN_API_TOKEN`, `SUPABASE_URL`,
   `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`. (Service created by hand instead? Add the same
   five under **Environment**.)
5. **Apply**. The first build takes a couple of minutes. Render deploys again on every push to `main`.
6. Open `https://<your-service>.onrender.com/healthz` → should say `ok`.
7. In **Logs**, look for `monitor server on … (TURN: Cloudflare)`. If it says `STUN only`, the env vars
   are missing. If you see `TURN credentials failed: Cloudflare TURN 401`, the ID or token is wrong.
   Fix them under **Environment**, then save (Render restarts the service).

To change keys later: Render → service → **Environment**. To rotate: create a new TURN key in
Cloudflare, update Render, then delete the old key in Cloudflare.

## 2b. Alerts (watch policy) setup
1. Supabase → **SQL Editor**: run `supabase/migrations/20261222000000_alerts.sql` (alerts + push subscriptions).
   **Do this before deploying the alerts version**, or the camera list will fail.
2. Generate web-push keys once, on your computer: `cd server && npx web-push generate-vapid-keys`.
3. Render → **Environment**: add `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` (and optionally `VAPID_SUBJECT`
   = `mailto:<your email>`). The private key goes only there (and your git-ignored `.env`).
4. After the deploy, `/healthz/full` shows `"push":"on"`.

## 3. Deploys
Accounts, cameras and pairing codes live in Supabase, so deploys no longer wipe them. A deploy still
drops live connections for a few seconds; viewers and vhmon reconnect by themselves. To skip deploys
for Android/docs-only pushes, set **Settings → Build & Deploy → Build Filters → Included paths**:
`server/**`, `web/**`, `render.yaml`.

## 4. Local run
Needs Docker Desktop running and the Supabase CLI (`brew install supabase/tap/supabase`).
```
supabase start                  # local Supabase with the migrations applied; prints its keys
supabase status -o env          # API_URL → SUPABASE_URL, PUBLISHABLE_KEY, SECRET_KEY
cp .env.example .env            # fill in the values; .env is git-ignored. CF_ values optional
cd server && npm install && npm run dev   # http://localhost:8080
```
Local email sign-ups need no confirmation. Local Google sign-in needs extra setup, so use email locally.
