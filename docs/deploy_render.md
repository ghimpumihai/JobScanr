# Deploying the web app on Render (free)

The scraper and the daily email already run on GitHub Actions, and the database is Supabase. Render hosts only
the web app (`web/`), from [`render.yaml`](../render.yaml) in the repository root.

What the free plan means: the app sleeps after 15 minutes without visitors, and the next visit waits up to about a
minute while it wakes; after that it is normal speed. No card is needed. One free web service can run all month
(750 free hours).

## 1. Get the code onto GitHub

Render builds from GitHub, so `render.yaml` and the web app changes it relies on (adapter-node, the `start`
script) must be pushed. Render follows the branch you pick in step 2; `main` is the usual one.

## 2. Create the service from the Blueprint

1. Sign up at render.com with your GitHub account, and let Render read the JobScanr repository.
2. **New → Blueprint**, pick the JobScanr repository and the branch. Render reads `render.yaml` and shows one web
   service, `jobscanr-web`, on the free plan in Frankfurt.
3. It asks for the values marked `sync: false`:
   - `ORIGIN`: `https://jobscanr-web.onrender.com`. If Render shows a different address for the service (when the
     name is taken it adds letters), use that one and update it later under **Environment**.
   - `SUPABASE_URL`: `https://<project-ref>.supabase.co` (Supabase: **Project Settings → Data API**, or the
     **Connect** button).
   - `SUPABASE_ANON_KEY`: the **publishable** key (the old name is anon key). Never the secret / service-role key.
4. **Apply**. The first build takes a few minutes; **Logs** shows it. It ends with `Listening on http://0.0.0.0:...`.

Never set on Render: `DATABASE_URL` (it carries the database password, and the web app does not need it),
`SUPABASE_SERVICE_ROLE_KEY` (it bypasses every row-level security rule), or `VITE_MOCK_AUTH=true` (it turns sign-in
off).

## 3. Supabase and Google sign-in

Supabase dashboard, **Authentication → URL Configuration**:

- Site URL: `https://jobscanr-web.onrender.com` (the service's address)
- Redirect URLs: add `https://jobscanr-web.onrender.com/auth/callback`

Google redirects to Supabase's own callback, which then sends the browser to the app, so nothing changes in Google
Cloud.

For the digest email to link to the app, set the `PORTAL_URL` secret of the GitHub `production` environment to
`https://jobscanr-web.onrender.com/inbox`.

## 4. Check it

```bash
curl -sI https://jobscanr-web.onrender.com/login
```

Expect `200` (the first request after a pause can take a minute), a `content-security-policy` header with
`script-src 'self' 'nonce-…'`, and `strict-transport-security`. Then sign in with Google in a browser. A Google
account without a `users` row is signed out with "This Google account has no JobScanr access yet" (next section).

## Letting someone in

Only Google accounts with a `users` row get in. To add one:

1. The person signs in once. They are refused, but Supabase now has their account: find their **User UID** in
   **Authentication → Users**.
2. From your own machine (with the production `DATABASE_URL` in `.env`), preview, then create their row:

```bash
python -m scripts.migrate_to_multiuser --dry-run --email them@example.com --auth-user-id <their User UID> --profile profile.json
```

```bash
python -m scripts.migrate_to_multiuser --email them@example.com --auth-user-id <their User UID> --profile profile.json
```

Run it once per person: for an email that already has a row, it overwrites that row's job filters. The script also
applies `db/schema.sql` first. The `--profile` file sets their starting job filters; they can change everything in
Settings afterwards.

## Updating

Every push to the branch the Blueprint follows redeploys the app (`autoDeploy` in `render.yaml`). Database changes
still go through CI's `sync-db` job on merge to `main`.

## Limits of this setup

- The rate-limit counts are kept in memory, so they reset whenever the free service sleeps or redeploys. Fine at
  this size. Keep it at one instance.
- Visitor addresses come from `CF-Connecting-IP`, which Render's edge sets on every request, so they cannot be
  forged by the visitor (Render's own guidance for rate limiting).
- The free machine is small (a fraction of a CPU, 512 MB), so pages are a little slower than on a paid plan.
- Remote fill: on (`REMOTE_APPLY_ENABLED=true`). Set `BROWSERBASE_API_KEY` and `BROWSERBASE_PROJECT_ID` (and optionally
  `REMOTE_APPLY_SESSION_SECRET`, `GROQ_API_KEY`) under **Environment**; without the Browserbase keys a fill fails to start.
