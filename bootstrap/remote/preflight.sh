#!/usr/bin/env bash
# Checks that this machine can be set up, before anything is changed. Problems go to stderr with exit code 1.
# On success prints what it could work out, as key=value lines for install.sh.
#   preflight.sh central|machine
set -euo pipefail
# shellcheck source=bootstrap/remote/common.sh
. "$(dirname "$0")/common.sh"

SUPPORTED_SYSTEMS="debian-13 ubuntu-24.04 ubuntu-26.04"
LOCATION_SERVICE=https://api.db-ip.com/v2/free/self
problems=0
problem() { echo "  Problem: $*" >&2; problems=$((problems + 1)); }
note() { echo "  Note: $*" >&2; }

case "$1" in
  # A server sold as 4 GB shows a little less, because the kernel keeps some.
  central) minimum_memory_mb=1800 suggested_memory_mb=3500 minimum_disk_gb=20 suggested_disk_gb=40 ;;
  machine) minimum_memory_mb=700 suggested_memory_mb=700 minimum_disk_gb=4 suggested_disk_gb=4 ;;
  *) echo "Unknown kind of machine: $1" >&2; exit 1 ;;
esac

check_system() {
  local system
  system=$(. /etc/os-release && echo "$ID-${VERSION_ID:-}")
  case " $SUPPORTED_SYSTEMS " in
    *" $system "*) ;;
    *) problem "$system is not supported. Supported: $SUPPORTED_SYSTEMS" ;;
  esac
  case "$(uname -m)" in
    x86_64) ;;
    *) problem "the processor type $(uname -m) is not supported" ;;
  esac
  [ -d /run/systemd/system ] || problem "systemd is not running"
}

check_resources() {
  local memory_mb disk_gb
  memory_mb=$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo)
  disk_gb=$(df --output=avail -k / | awk 'NR == 2 {print int($1 / 1024 / 1024)}')
  if [ "$memory_mb" -lt "$minimum_memory_mb" ]; then
    problem "$memory_mb MB of memory. At least $minimum_memory_mb MB is needed"
  elif [ "$memory_mb" -lt "$suggested_memory_mb" ]; then
    note "$memory_mb MB of memory is less than suggested ($suggested_memory_mb MB)"
  fi
  if [ "$disk_gb" -lt "$minimum_disk_gb" ]; then
    problem "$disk_gb GB of free disk space. At least $minimum_disk_gb GB is needed"
  elif [ "$disk_gb" -lt "$suggested_disk_gb" ]; then
    note "$disk_gb GB of free disk space is less than suggested ($suggested_disk_gb GB)"
  fi
}

# "Used for something else" means: a program other than the SSH server accepts connections from the network,
# or containers or a known panel exist.
check_unused() {
  local ssh_ports listener address port path runtime
  # sshd is not on the PATH of every sudo configuration. Not -T, which fails while the SSH server is stopped, because only
  # the running service has the folder /run/sshd. A machine without an SSH server has no ports of one.
  ssh_ports=" $(PATH=$PATH:/usr/sbin sshd -G 2>/dev/null | awk '$1 == "port" {printf "%s ", $2}' || true)"
  while read -r listener; do
    [ -n "$listener" ] || continue
    address=$(awk '{print $4}' <<< "$listener")
    port=${address##*:}
    case "$address" in 127.* | '[::1]'* | '[::ffff:127.'* | *%lo:*) continue ;; esac
    # Debian answers local name lookups (LLMNR) on every address, and Tailscale listens for its own devices.
    case "$listener" in *'users:(("systemd-resolve"'* | *'users:(("tailscaled"'*) continue ;; esac
    case "$ssh_ports" in *" $port "*) continue ;; esac
    problem "something already listens on port $port: $(awk '{print $6}' <<< "$listener")"
  done <<< "$(ss -Hltnp)"
  for runtime in docker podman; do
    if command -v "$runtime" > /dev/null && [ -n "$("$runtime" ps -aq 2>/dev/null)" ]; then
      problem "$runtime containers exist"
    fi
  done
  for path in /etc/dokploy /etc/pve /etc/kubernetes /data/coolify; do
    if [ -e "$path" ]; then problem "$path exists"; fi
  done
}

suggest_name() {
  local current
  current=$(hostname -s 2>/dev/null || true)
  # A name the owner chose while ordering is the best suggestion. Names made up by providers are not.
  if [[ $current =~ ^[a-z][a-z0-9-]{1,62}$ ]] && ! [[ $current =~ ^(localhost|ubuntu|debian|vps|vm|srv|server|host|cloud|static|ip-) ]] && ! [[ $current =~ [0-9]{3} ]]; then
    echo "$current"
  else
    shuf -n 1 "$SOURCE_DIR/remote/names.txt"
  fi
}

detect_location() {
  python3 -I - "$LOCATION_SERVICE" "$SOURCE_DIR/remote/locations.txt" <<'PYTHON' || true
import json, sys, urllib.request

service, locations_path = sys.argv[1:]
try:
    with urllib.request.urlopen(service, timeout=8) as response:
        found = json.loads(response.read(65536))
except (OSError, ValueError):
    sys.exit()

def clean(value):
    return "".join(letter for letter in str(value or "") if letter.isprintable() and letter != "=")[:60]

country, city = clean(found.get("countryCode")), clean(found.get("city"))
if city:
    print(f"detected_city={city}, {country}")
with open(locations_path, encoding="utf-8") as locations:
    for line in locations:
        location_country, code, name = line.rstrip("\n").split(" ", 2)
        if location_country == country and city.lower().startswith(name.lower()):
            print(f"location={code}")
            break
PYTHON
}

check_system
# After the first run these would only find Fleet's own work.
if [ ! -e "$ANSWERS_FILE" ]; then
  check_resources
  check_unused
fi
if [ "$problems" -gt 0 ]; then
  echo "This machine cannot be used as it is. Its setup was not changed. If it is in use, choose another one or reinstall it." >&2
  exit 1
fi
echo "name=$(suggest_name)"
detect_location
