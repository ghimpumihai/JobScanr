#!/bin/bash
# First boot of the JobScanr web server (Terraform template: values in dollar-brace are filled in by main.tf, so
# shell variables here are written without braces). Runs once, as root. Progress: /var/log/cloud-init-output.log
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

echo "== JobScanr setup: firewall"
# Oracle's Ubuntu image rejects everything but SSH in its own iptables rules; accept 80 and 443 before that REJECT.
for port in 80 443; do
  if ! iptables -C INPUT -p tcp -m state --state NEW --dport $port -j ACCEPT 2>/dev/null; then
    reject=$(iptables -L INPUT --line-numbers -n | awk '$2 == "REJECT" { print $1; exit }')
    if [ -n "$reject" ]; then
      iptables -I INPUT "$reject" -p tcp -m state --state NEW --dport $port -j ACCEPT
    else
      iptables -A INPUT -p tcp -m state --state NEW --dport $port -j ACCEPT
    fi
  fi
done
if command -v netfilter-persistent >/dev/null; then netfilter-persistent save; fi

echo "== JobScanr setup: swap (small servers only)"
if [ "$(awk '/MemTotal/ { print $2 }' /proc/meminfo)" -lt 2000000 ] && [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "== JobScanr setup: DuckDNS"
# DuckDNS takes the address the request comes from: this server's public IP.
for attempt in 1 2 3 4 5; do
  if curl -fsS "https://www.duckdns.org/update?domains=${duckdns_name}&token=${duckdns_token}&ip=" | grep -q '^OK'; then
    break
  fi
  if [ "$attempt" = 5 ]; then
    echo "DuckDNS refused the update: check the name and token" >&2
    exit 1
  fi
  sleep 10
done

echo "== JobScanr setup: packages"
apt-get update
apt-get install -y ca-certificates curl git caddy
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs

echo "== JobScanr setup: settings"
id jobscanr >/dev/null 2>&1 || useradd --create-home --shell /bin/bash jobscanr
install -d -m 700 /etc/jobscanr
printf '%s\n' '${repo_url}' > /etc/jobscanr/repo
printf '%s\n' '${repo_branch}' > /etc/jobscanr/branch
printf '%s' '${github_token}' > /etc/jobscanr/github_token
chmod 600 /etc/jobscanr/github_token

# Read by systemd, as root, before it starts the app as the jobscanr user. Add the remote fill settings here
# (see .env.example), then: sudo systemctl restart jobscanr-web
cat > /etc/jobscanr/web.env <<'EOF'
ORIGIN=https://${duckdns_name}.duckdns.org
HOST=127.0.0.1
PORT=3000
BODY_SIZE_LIMIT=3M
ADDRESS_HEADER=X-Forwarded-For
XFF_DEPTH=1
SUPABASE_URL=${supabase_url}
SUPABASE_ANON_KEY=${supabase_anon_key}
EOF
chmod 600 /etc/jobscanr/web.env

echo "== JobScanr setup: update script"
cat > /usr/local/bin/jobscanr-update <<'EOF'
#!/bin/bash
# Fetch the latest code, rebuild the web app and restart it: sudo jobscanr-update
set -euo pipefail
APP=/home/jobscanr/JobScanr
TOKEN=$(cat /etc/jobscanr/github_token 2>/dev/null || true)
# A private repository's read-only token is passed per command, never written into .git/config.
AUTH="credential.helper="
if [ -n "$TOKEN" ]; then
  AUTH="http.extraheader=AUTHORIZATION: basic $(printf 'x-access-token:%s' "$TOKEN" | base64 -w0)"
fi
if [ -d "$APP/.git" ]; then
  sudo -iu jobscanr git -C "$APP" -c "$AUTH" pull --ff-only
else
  sudo -iu jobscanr git -c "$AUTH" clone --branch "$(cat /etc/jobscanr/branch)" "$(cat /etc/jobscanr/repo)" "$APP"
fi
sudo -iu jobscanr bash -c "cd $APP/web && npm ci && npm run build"
if systemctl is-enabled --quiet jobscanr-web 2>/dev/null; then
  systemctl restart jobscanr-web
fi
EOF
chmod 755 /usr/local/bin/jobscanr-update

echo "== JobScanr setup: clone and build"
/usr/local/bin/jobscanr-update

echo "== JobScanr setup: service"
cat > /etc/systemd/system/jobscanr-web.service <<'EOF'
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
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now jobscanr-web

echo "== JobScanr setup: HTTPS"
# Caddy gets and renews the Let's Encrypt certificate itself, and adds X-Forwarded-For for the rate limits.
cat > /etc/caddy/Caddyfile <<'EOF'
${duckdns_name}.duckdns.org {
	reverse_proxy 127.0.0.1:3000
}
EOF
systemctl restart caddy

echo "== JobScanr setup: done. https://${duckdns_name}.duckdns.org"
