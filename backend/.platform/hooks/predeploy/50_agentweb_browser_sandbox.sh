#!/bin/bash
# ENG-3187 phase B: install the sandbox the agent's browser server runs in (files in .platform/agentweb-browser/).
#
# Runs as root on every application deployment, before the backend starts, so the backend's user (webapp) starts with the shared group. It never fails
# the deployment: if a step fails it says so here and the backend's start-up self-check reports the sandbox as missing or failing, and in production
# the backend then refuses to start a browser server at all (backend/src/mcp/client/browserSandbox.ts).
set -uo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../agentweb-browser" && pwd)"
APP_USER=webapp
SHARED_GROUP=agentweb-browser
BASE=/var/lib/agentweb-browser

log() { echo "agentweb-browser-sandbox: $*"; }

install_sandbox() {
  set -e
  getent group "$SHARED_GROUP" >/dev/null || groupadd --system "$SHARED_GROUP"
  id "$APP_USER" >/dev/null 2>&1 || { log "user $APP_USER does not exist"; return 1; }
  id -nG "$APP_USER" | tr ' ' '\n' | grep -qx "$SHARED_GROUP" || usermod -aG "$SHARED_GROUP" "$APP_USER"

  # The work root: the backend makes one folder per browser server in it (group-shared with that server); the servers cannot list it.
  install -d -o root -g root -m 0755 "$BASE"
  install -d -o "$APP_USER" -g "$SHARED_GROUP" -m 0710 "$BASE/work"

  install -d -o root -g root -m 0755 /usr/local/libexec/agentweb-browser
  local file
  for file in launch.js probe.js egress-proxy.js; do
    install -o root -g root -m 0644 "$SRC/$file" "/usr/local/libexec/agentweb-browser/$file"
  done
  install -o root -g root -m 0755 "$SRC/agentweb-browser-run" /usr/local/sbin/agentweb-browser-run

  # The egress proxy: its unit gets this host's node and its resolvers (the only private addresses it may reach, for DNS).
  local node_bin dns_allow="" ns
  node_bin=$(command -v node)
  [ -n "$node_bin" ] || { log "node not found"; return 1; }
  while read -r ns; do
    if [[ "$ns" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then dns_allow="${dns_allow}IPAddressAllow=${ns}/32"$'\n'; fi
  done < <(awk '/^nameserver[[:space:]]/{print $2}' /etc/resolv.conf)
  sed -e "s#@NODE@#${node_bin}#" "$SRC/agentweb-browser-egress.service" \
    | awk -v allow="$dns_allow" '{ if ($0 == "@DNS_ALLOW@") printf "%s", allow; else print }' \
    > /etc/systemd/system/agentweb-browser-egress.service
  chmod 0644 /etc/systemd/system/agentweb-browser-egress.service
  systemctl daemon-reload
  systemctl enable agentweb-browser-egress.service >/dev/null 2>&1
  systemctl restart agentweb-browser-egress.service

  # sudo ignores files in sudoers.d whose name has a dot, so the candidate can sit beside the live rule until it has been checked.
  local candidate
  candidate=$(mktemp /etc/sudoers.d/.agentweb-browser.XXXXXX)
  install -o root -g root -m 0440 "$SRC/sudoers" "$candidate"
  if visudo -cf "$candidate" >/dev/null; then
    mv -f "$candidate" /etc/sudoers.d/agentweb-browser
  else
    rm -f "$candidate"
    log "the sudoers rule did not pass visudo; not installed"
    return 1
  fi
}

# Run in a subshell outside any if/&&/||, so `set -e` inside it really stops at the first failed step (bash ignores -e in a condition).
( install_sandbox )
rc=$?
if [ "$rc" -eq 0 ]; then
  log "installed"
else
  log "NOT installed (step failed, exit $rc); the browser server will not start in production until this is fixed"
fi
exit 0
