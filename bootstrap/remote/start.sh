#!/usr/bin/env bash
# Starts a run in the background, or continues one that was interrupted.
#   start.sh central|machine|lockdown true|false true|false [repository]   new run. After the playbook come fleet_build,
#                                                  fleet_allow_downgrade and fleet_repository. On stdin come a line with an auth key and one with an API key of
#                                                  Dokploy. Both may be empty
#   start.sh resume
set -euo pipefail
# shellcheck source=bootstrap/remote/common.sh
. "$(dirname "$0")/common.sh"

if [ "$1" != resume ]; then
  playbook=$1
  build=$2
  allow_downgrade=$3
  repository=${4:-}
  umask 077
  mkdir -p "$INVENTORY_DIR/host_vars/localhost" "$LOG_DIR"
  chmod 700 "$STATE_DIR" "$LOG_DIR"

  auth_key="" dokploy_key=""
  IFS= read -r auth_key || true
  IFS= read -r dokploy_key || true
  if [ -n "$auth_key$dokploy_key" ]; then
    {
      [ -z "$auth_key" ] || printf 'fleet_tailscale_auth_key: "%s"\n' "$auth_key"
      [ -z "$dokploy_key" ] || printf 'fleet_dokploy_api_key: "%s"\n' "$dokploy_key"
    } > "$AUTH_KEY_FILE"
  fi

  # Settings are inventory variables, not extra variables, so that a role can still override one with set_fact.
  cat > "$INVENTORY_DIR/hosts.yml" <<YAML
all:
  hosts:
    localhost:
      ansible_connection: local
      ansible_python_interpreter: /usr/bin/python3
      fleet_repository: "$repository"
YAML
  # The options for one run have files of their own, whose names sort after answers.yml, because a value saved there would
  # win over hosts.yml.
  set_for_this_run() { # set_for_this_run <file> <setting> <true or false>
    if [ "$3" = true ]; then
      printf '%s: true\n' "$2" > "$INVENTORY_DIR/host_vars/localhost/$1"
    else
      rm -f "$INVENTORY_DIR/host_vars/localhost/$1"
    fi
  }
  set_for_this_run build.yml fleet_build "$build"
  set_for_this_run downgrade.yml fleet_allow_downgrade "$allow_downgrade"
  ln -sfn "$ANSWERS_FILE" "$INVENTORY_DIR/host_vars/localhost/answers.yml"
  ln -sfn "$AUTH_KEY_FILE" "$INVENTORY_DIR/host_vars/localhost/auth-key.yml"
  [ -e "$AUTH_KEY_FILE" ] || rm -f "$INVENTORY_DIR/host_vars/localhost/auth-key.yml"

  install -m 644 "$SOURCE_DIR/remote/$UNIT" "/etc/systemd/system/$UNIT"
  systemctl daemon-reload
  systemctl enable --quiet "$UNIT"

  if [ -e "$LOG_FILE" ]; then mv -f "$LOG_FILE" "$LOG_FILE.1"; fi
  : > "$LOG_FILE"
  rm -f "$RESULT_FILE" "$RESTART_FILE" "$RESTARTING_FILE"
  # central includes everything in machine, so running only the machine part does not change what it is.
  if [ "$playbook" = central ] || { [ "$playbook" = machine ] && [ ! -e "$PLAYBOOK_FILE" ]; }; then
    printf '%s\n' "$playbook" > "$PLAYBOOK_FILE"
  fi
  printf '%s\n' "$playbook" > "$PENDING_FILE"
  # A power failure leaves files empty that were just written, and an empty script ends with success.
  sync
fi

systemctl start "$UNIT"
