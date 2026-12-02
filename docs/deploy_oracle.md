# Deploying the web app for free: Oracle Cloud + DuckDNS + Caddy

The scraper and the daily email already run on GitHub Actions, and the database is Supabase. This guide hosts
only the web app (`web/`), at no cost:

```
browser ──https──▶ Caddy (:443, free Let's Encrypt certificate) ──▶ node build (127.0.0.1:3000) ──▶ Supabase
                   on an Oracle Cloud Always Free server, reached at your-name.duckdns.org
```

What the app needs, and why this setup gives it: one long-running Node process (the rate limits are counted in
memory, and a remote fill keeps a request open for a minute or more), and a fixed HTTPS address (Google sign-in
returns to an address registered in Supabase, and session cookies must travel over HTTPS only).

Free tiers change; check Oracle's current Always Free terms when you sign up.

Replace `your-name` everywhere below with the DuckDNS name you pick.

## Quick way: the Terraform stack (does steps 1-7 for you)

[`deploy/oracle/`](../deploy/oracle) creates the network, the firewall rules (Oracle's and the server's own), the
server with a public IP, points DuckDNS at it, builds the app, runs it under systemd and sets up Caddy. Oracle's
**Resource Manager** runs it inside the console: nothing to install, no API keys.

1. On duckdns.org: sign in, add your subdomain (`your-name`; the IP can stay empty) and copy your **token**.
2. In Supabase, **Project Settings → API**: copy the project URL and the **anon** key.
3. Have an SSH public key ready (e.g. the contents of `~/.ssh/id_ed25519.pub`; create one with `ssh-keygen -t ed25519`).
4. Make the upload file:

   ```bash
   cd deploy/oracle && zip jobscanr-oracle.zip main.tf cloud-init.sh
   ```

5. Oracle console, ☰ → **Developer Services → Resource Manager → Stacks → Create stack**: **My configuration**,
   **.Zip file**, upload `jobscanr-oracle.zip`, Terraform version 1.5.x, **Next**.
6. Fill in the variables: SSH key, DuckDNS name and token, Supabase URL and anon key. For a private repository,
   also a GitHub fine-grained token with read-only **Contents** access to it (it stays on the server in
   `/etc/jobscanr/github_token` for updates). Leave the rest. **Next**, tick **Run apply**, **Create**.
7. When the job finishes, its **Outputs** show the public IP and the SSH command. The server then needs 5-10 more
   minutes for its own setup; follow it with the `setup_log` command from the outputs.
8. Continue with **step 8** below (Supabase URLs), then step 9.

If the apply fails with **"Out of host capacity"**: **Edit stack → variables**, set `availability_domain_number` to
2 (or 3), and apply again. Still none: set `shape` to `VM.Standard.E2.1.Micro` (1 GB; the stack adds swap). Delete
anything you created by hand in the console first, so the free limits are not used twice.

To update the app later: `ssh ubuntu@<public IP>` then `sudo jobscanr-update`. To add the remote fill settings: edit
`/etc/jobscanr/web.env` on the server (step 5 lists them), then `sudo systemctl restart jobscanr-web`.
**Destroy** in Resource Manager removes everything the stack made.

The rest of this guide is the same setup by hand.

## 1. Create the server (Oracle Cloud console)

1. Sign up at cloud.oracle.com. A card is asked for to verify you; Always Free resources are not charged.
2. **Compute → Instances → Create instance**:
   - Image: **Ubuntu 24.04**.
   - Shape: **VM.Standard.A1.Flex** (Ampere, ARM), 1 OCPU and 6 GB memory. If the region says "out of capacity",
     retry later or pick another availability domain. The 1 GB AMD micro shape also runs the app, but building it
     there needs swap (see step 4).
   - Networking: keep "Assign a public IPv4 address" on.
   - SSH keys: upload your public key (or save the generated one).
3. Note the instance's **public IP**.
4. Open the web ports: **Networking → Virtual cloud networks → your VCN → Security lists → Default security list →
   Add ingress rules**: source `0.0.0.0/0`, TCP, destination port `80`; and the same for `443`.
5. Optional but recommended: **upgrade the account to Pay As You Go** (Billing). It still costs nothing within the
   Always Free limits, and Oracle does not reclaim idle Always Free servers on such accounts. A low-traffic app like
   this one looks idle.

## 2. Point a free DuckDNS name at it

1. Sign in at duckdns.org, add a subdomain (`your-name`), and set its IP to the server's public IP.
2. The IP stays the same while the instance exists. If you ever recreate the instance, update it here.
3. Check from your machine: `dig +short your-name.duckdns.org` prints the server's IP.

## 3. Open the ports inside the server too

Oracle's Ubuntu images ship their own firewall rules, which reject everything except SSH. This is the second
firewall, and forgetting it is the usual reason the site does not load. SSH in (`ssh ubuntu@<public IP>`), then:

```bash
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
```

```bash
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
```

```bash
sudo netfilter-persistent save
```

Do not open port 3000: the app listens on 127.0.0.1 only, and Caddy is the one way in.

## 4. Install Node 22 and build the app

```bash
sudo apt-get update && sudo apt-get install -y git curl
```

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
```

On the 1 GB micro shape only, add swap first so the build does not run out of memory:

```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile && echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

Create a user for the app and clone the repository as that user. For a private repository, add a read-only
[deploy key](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys) and
clone over SSH.

```bash
sudo useradd --create-home --shell /bin/bash jobscanr
```

```bash
sudo -iu jobscanr git clone <your repository URL> JobScanr
```

```bash
sudo -iu jobscanr bash -c 'cd JobScanr/web && npm ci && npm run build'
```

`npm run build` writes the server to `web/build`. It needs no secrets: the server reads its settings when it
starts.

## 5. The app's settings

Create `/etc/jobscanr/web.env`, readable by root only (systemd reads it before dropping to the `jobscanr` user):

```bash
sudo mkdir -p /etc/jobscanr && sudo touch /etc/jobscanr/web.env && sudo chmod 600 /etc/jobscanr/web.env && sudo nano /etc/jobscanr/web.env
```

```ini
# Where the app is served; form actions are refused from any other origin.
ORIGIN=https://your-name.duckdns.org
# Listen on this machine only: Caddy forwards to it.
HOST=127.0.0.1
PORT=3000
# A 2 MB CV fits (adapter-node's default limit is 512K).
BODY_SIZE_LIMIT=3M
# Caddy appends the visitor's address to X-Forwarded-For; the last entry is the real one.
ADDRESS_HEADER=X-Forwarded-For
XFF_DEPTH=1

# Supabase: Project Settings → API. The anon key is the public one.
SUPABASE_URL=https://<project-ref>.supabase.co
SUPABASE_ANON_KEY=<anon key>

# Optional: the remote fill trial. Leave out to keep it off. See .env.example for the provider settings.
# REMOTE_APPLY_ENABLED=true
# REMOTE_APPLY_USER_IDS=1
# BROWSERBASE_API_KEY=...
# BROWSERBASE_PROJECT_ID=...
# REMOTE_APPLY_SESSION_SECRET=<a long random string, e.g. from: openssl rand -hex 32>
# GROQ_API_KEY=...            # redrafts in the fill drawer
```

Never put these on the server:

- `DATABASE_URL`: it carries the database password, and the web app does not need it.
- `SUPABASE_SERVICE_ROLE_KEY`: it bypasses every row-level security rule. Only the GitHub Actions fill-plan step uses it.
- `VITE_MOCK_AUTH=true`: it turns sign-in off.

## 6. Run it as a service (systemd)

Create `/etc/systemd/system/jobscanr-web.service`:

```bash
sudo nano /etc/systemd/system/jobscanr-web.service
```

```ini
[Unit]
Description=JobScanr web app
After=network-online.target
Wants=network-online.target

[Service]
User=jobscanr
WorkingDirectory=/home/jobscanr/JobScanr/web
EnvironmentFile=/etc/jobscanr/web.env
ExecStart=/usr/bin/node build
Restart=on-failure
RestartSec=5
# The app only reads its own files and talks to the network.
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now jobscanr-web
```

```bash
curl -sI http://127.0.0.1:3000/login
```

The last command should print `HTTP/1.1 200 OK`. If not, `journalctl -u jobscanr-web -n 50` shows why.

## 7. HTTPS with Caddy

Ubuntu 24.04 packages Caddy:

```bash
sudo apt-get install -y caddy
```

Replace `/etc/caddy/Caddyfile` with:

```
your-name.duckdns.org {
	reverse_proxy 127.0.0.1:3000
}
```

```bash
sudo systemctl reload caddy
```

Caddy gets a Let's Encrypt certificate for the name on its own (ports 80 and 443 must be open, steps 1 and 3) and
renews it. It sets `X-Forwarded-For`, which the rate limits read (step 5). It has no response time limit, so a
long remote fill is not cut off.

## 8. Supabase and Google sign-in

In the Supabase dashboard, **Authentication → URL Configuration**:

- Site URL: `https://your-name.duckdns.org`
- Redirect URLs: add `https://your-name.duckdns.org/auth/callback`

Google redirects to Supabase's own callback, which then sends the browser to the app; the Google Cloud OAuth client
keeps its existing Supabase redirect URI. Nothing changes there.

## 9. Check it

From your own machine:

```bash
curl -sI https://your-name.duckdns.org/login
```

Expect `200`, a `content-security-policy` header with `script-src 'self' 'nonce-…'`, and `strict-transport-security`.

Then sign in with Google in a browser. A Google account without a `users` row is signed out with "This Google
account has no JobScanr access yet" (next section).

Rate limits per visitor: refresh any page more than 300 times in a minute from one network and you get `429`;
another network is still served. If both are refused together, the proxy settings in step 5 are wrong and every
visitor is counted as one.

## 10. Letting someone in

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

Run it once per person: for an email that already has a row, it overwrites that row's job filters. The script also applies `db/schema.sql` first. The `--profile` file sets their starting job filters; they can
change everything in Settings afterwards.

## Updating

After merging to `main` (CI applies database changes on its own):

```bash
sudo -iu jobscanr bash -c 'cd JobScanr && git pull && cd web && npm ci && npm run build' && sudo systemctl restart jobscanr-web
```

Users with the page open see a short reload. Keep the server patched:

```bash
sudo apt-get update && sudo apt-get upgrade -y
```

## Limits of this setup

- One server, one process: the rate-limit counts reset when the app restarts. Fine at this size; running more than
  one process needs a shared store first (see `web/src/lib/server/rateLimit.ts`).
- The server has ports 80 and 443 open to the internet. Only Caddy listens on them.
- Moving to your own domain later: point it at the server, change the name in the Caddyfile, `ORIGIN` and the two
  Supabase URLs. With the domain on Cloudflare you can instead use a Cloudflare Tunnel (no open ports); then set
  `ADDRESS_HEADER=CF-Connecting-IP` and remove `XFF_DEPTH`.
