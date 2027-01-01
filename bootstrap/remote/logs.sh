#!/usr/bin/env bash
# For install.sh --logs, on the central machine.
#   logs.sh ask    asks Fleet for its log servers, prints their addresses and keeps the answer
#   logs.sh save   makes that answer the settings of this machine
set -euo pipefail
# shellcheck source=bootstrap/remote/common.sh
. "$(dirname "$0")/common.sh"

APP_DIR=/opt/fleet
TOKEN_FILE=/etc/fleet/log-write-token
# In memory, because it has the token. Only root can read it.
ANSWER_FILE=/run/fleet/log-delivery
# Only addresses of the tailnet, and only the port of the gateway, so that Fleet can name nothing else.
SERVER_PATTERN='http://100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}:9427'
MOST_SERVERS=2

read_servers() { sed -n 's/^server //p' "$1"; }

umask 077
case "$1" in
  ask)
    mkdir -p "$(dirname "$ANSWER_FILE")"
    rm -f "$ANSWER_FILE"
    new_file=$ANSWER_FILE.new
    trap 'rm -f "$new_file"' EXIT
    docker compose --project-directory "$APP_DIR" exec -T web node dist/web/database.js log-delivery > "$new_file"
    count=$(read_servers "$new_file" | wc -l)
    if [ "$count" -lt 1 ] || [ "$count" -gt "$MOST_SERVERS" ] || read_servers "$new_file" | grep -qvxE "$SERVER_PATTERN" \
      || ! grep -qxE 'token [0-9a-f]{64}' "$new_file"; then
      echo "Fleet gave no log servers that can be used" >&2
      exit 1
    fi
    read_servers "$new_file"
    mv "$new_file" "$ANSWER_FILE"
    ;;
  save)
    # A list over several lines would leave its other lines behind.
    if grep -qE '^fleet_log_servers:[[:space:]]*(#.*)?$' "$ANSWERS_FILE"; then
      echo "fleet_log_servers in $ANSWERS_FILE is a list over several lines. Write it as [] and run this again" >&2
      exit 1
    fi
    sed -n 's/^token //p' "$ANSWER_FILE" > "$TOKEN_FILE.new"
    mv "$TOKEN_FILE.new" "$TOKEN_FILE"
    servers=$(read_servers "$ANSWER_FILE" | sed 's/.*/"&"/' | paste -sd, -)
    {
      sed '/^fleet_log_servers:/d; /^fleet_log_write_token_file:/d' "$ANSWERS_FILE"
      echo
      echo "fleet_log_servers: [$servers]"
      echo "fleet_log_write_token_file: $TOKEN_FILE"
    } > "$ANSWERS_FILE.new"
    mv "$ANSWERS_FILE.new" "$ANSWERS_FILE"
    rm -f "$ANSWER_FILE"
    ;;
  *) echo "Use ask or save" >&2; exit 1 ;;
esac
