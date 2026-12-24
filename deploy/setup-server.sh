#!/usr/bin/env bash
# Installs or updates Calwire on an Ubuntu or Debian server, with HTTPS.
#
#   sudo bash setup-server.sh calendars.example.com
#
# Point the domain at this server first. Without a domain it uses <server ip>.sslip.io, which is fine for trying it out.
# Running it again updates Calwire and keeps your settings and data.
set -euo pipefail

DIR=${CALWIRE_DIR:-/opt/calwire}
REPO=${CALWIRE_REPO:-https://github.com/deepunyk/calwire}
say() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nError: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || fail "run this with sudo"
command -v apt-get >/dev/null || fail "this script needs Ubuntu or Debian"
export DEBIAN_FRONTEND=noninteractive
for tool in curl git openssl; do
  command -v "$tool" >/dev/null || { say "Installing $tool"; apt-get update -q && apt-get install -qy "$tool" ca-certificates; }
done
if ! docker compose version >/dev/null 2>&1; then
  say "Installing Docker"
  curl -fsSL https://get.docker.com | sh
fi

if [ -d "$DIR/.git" ]; then
  say "Updating Calwire"
  git -C "$DIR" pull --ff-only
else
  say "Downloading Calwire"
  git clone --depth 1 "$REPO" "$DIR"
fi
cd "$DIR"

setting() { sed -n "s/^$1=//p" .env | tail -1; }
if [ ! -f .env ]; then
  domain=${1:-$(curl -4fsS https://api.ipify.org | tr . -).sslip.io}
  say "Creating settings for $domain"
  (
    umask 077
    sed -e "s|^PUBLIC_URL=.*|PUBLIC_URL=https://$domain|" \
      -e "s|^DOMAIN=.*|DOMAIN=$domain|" \
      -e "s|^API_KEYS=.*|API_KEYS=$(openssl rand -hex 32)|" \
      -e "s|^ENCRYPTION_KEY=.*|ENCRYPTION_KEY=$(openssl rand -base64 32)|" \
      -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -hex 16)|" .env.example >.env.new
    mv .env.new .env
  )
elif [ -n "${1:-}" ] && [ "$1" != "$(setting DOMAIN)" ]; then
  say "Changing the domain to $1"
  sed -i -e "s|^PUBLIC_URL=.*|PUBLIC_URL=https://$1|" -e "s|^DOMAIN=.*|DOMAIN=$1|" .env
fi

say "Starting Calwire (the first build takes a few minutes)"
docker compose up -d --build --wait --wait-timeout 300 || { docker compose logs --tail 40 calwire; fail "Calwire did not start, see the log above"; }

url=$(setting PUBLIC_URL)
say "Waiting for the HTTPS certificate"
if curl -fsS ${CALWIRE_CURL_FLAGS:-} --retry 30 --retry-delay 2 --retry-all-errors --max-time 90 "$url/healthz" >/dev/null 2>&1; then
  echo "Calwire is running at $url"
else
  docker compose logs --tail 20 caddy
  fail "Calwire is running, but $url can't be reached. Check that the domain points to this server and that ports 80 and 443 are open, then run this again."
fi
cat <<DONE

Settings and API key   $DIR/.env   (back this file up)
Google redirect URI    $url/oauth/google/callback
Microsoft redirect URI $url/oauth/microsoft/callback

Next: add Google or Microsoft credentials to $DIR/.env and run this script again.
DONE
