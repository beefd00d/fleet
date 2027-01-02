#!/usr/bin/env bash
# Sets up a machine from this workstation. Needs only git and ssh here. Runs on macOS's bash 3.2 too.
# How it works and why: docs/bootstrap.md
set -euo pipefail
export LC_ALL=C

usage() {
  cat <<'TEXT'
Usage: ./bootstrap/install.sh [options] root@<ip>   (or <user>@<ip>, if that user can use sudo)
       ./bootstrap/install.sh --lockdown <name or root@<ip>>

Sets up the Fleet host (Dokploy panel and Fleet), or any single machine with --machine-only.
Run the same command again to reconnect to a run, to continue after a failure, or to check a finished machine.

  -p <port>                    SSH port of the machine now (default 22)
  --machine-only               Leave out Dokploy's panel and Fleet. Later runs remember it
  --central                    Add Dokploy's panel and Fleet to a machine that was set up with --machine-only
  --pulse                      Also install Pulse, which watches all machines. For a Fleet host that is set up. Asks
                               for an API key of the Dokploy panel, which is removed when the setup has succeeded
  --logs                       Also send the logs of the Fleet host to the log servers that Fleet has. For a Fleet
                               host that is set up. Later runs remember it. Run it again after you add a log server
  --build                      Build Fleet's images on the VPS instead of downloading a release
  --allow-downgrade            Go on when this clone has an older version of Fleet than the machine. Without it, the
                               run stops before it changes anything. Read "Downgrading" in docs/operations.md first
  --lockdown                   Close public SSH on a machine that was set up from this workstation. Logs in over
                               Tailscale to prove that it still can. Otherwise the machine undoes it by itself

Answers. Whatever is given here is not asked:
  --name <word>                Permanent name and hostname, such as atlas
  --location <code>            Location code, such as nyc
  --admin-user <name>          Your user on the machine
  --domain <domain>            Base domain, such as example.dev
  --roles <codes>              With --machine-only: role codes such as app,prx
  --timezone <zone>            Default: this workstation's
  --owner-login <login>        Tailscale login that may use Fleet. Default: whoever signs the machine in
  --fleet-ssh-port <port>      Port of the normal SSH server from now on (default 5822). For a machine that was set up from
                               another workstation: the port that it has
  --admin-key-file <file>      Public SSH keys for your user. Default: found in ~/.ssh and the SSH agent
  --yes                        Accept every suggestion and ask nothing

Running without anyone present:
  --tailscale-auth-key <file>  File that holds a Tailscale auth key. A file, because arguments are visible in ps
  --dokploy-key-file <file>    With --pulse: file that holds the API key of the Dokploy panel. Without this it is asked for
  --sudo-password-file <file>  File that holds the sudo password of <user>, if the first login is <user>@<ip> and sudo
                               asks for one. Only you may be able to read it. Without this it is asked for
  --ssh-identity <file>        Private key to connect with. Then ~/.ssh and the SSH agent are not used,
                               as long as --admin-key-file is given too
  --ssh-option <option>        Passed to ssh as -o <option>. Can be repeated
TEXT
}

readonly DEFAULT_SSH_PORT=22
# Defaults of the roles, in group_vars/all.yml. A value in the machine's own settings wins: see learn_ports.
readonly DEFAULT_FLEET_SSH_PORT=5822 DEFAULT_FLEET_PORT=8443 DEFAULT_PANEL_PORT=8444 DEFAULT_PULSE_PORT=8445
readonly SSH_LOST=255
readonly RUN_FAILED=3
readonly RECONNECT_SECONDS=900
readonly RECONNECT_PAUSE_SECONDS=5
readonly FIRST_ANSWER_SECONDS=180
readonly DROPPED_LOGIN_SECONDS=60
readonly PORT_CHECK_SECONDS=5
readonly DEFAULT_UNDO_MINUTES=5
readonly RESTART_MINUTES=5
# lockdown_apply_minutes of the role lockdown
readonly LONGEST_UNDO_MINUTES=15
readonly PROOF_ATTEMPTS=3
readonly WEB_APP_SECONDS=60 WEB_APP_ADDRESS=http://127.0.0.1:8700/healthz
readonly NOT_ARMED=3
readonly SUDO_REFUSED=4
readonly COMMAND_NOT_FOUND=127
# SSH until lockdown and Tailscale SSH, Traefik, Docker Swarm, Dokploy's panel, Pulse, its agent, Fleet, the sender of logs, and a log server.
# As in check-ports.yml of the base role.
readonly USED_PORTS="22 80 443 2377 3000 7655 7946 8700 9191 9427 9428 5514"
readonly REMOTE_DIR=/opt/fleet-bootstrap
readonly REMOTE_SCRIPTS=$REMOTE_DIR/source/remote
readonly ANSWERS_FILE=/etc/fleet/bootstrap.yml
readonly CHANGE_ANSWER="Change it in $ANSWERS_FILE on the machine, then run the same command again"
readonly PENDING_FILE=/var/lib/fleet/bootstrap/pending
readonly RESULT_FILE=/var/lib/fleet/bootstrap/result
readonly PLAYBOOK_FILE=/var/lib/fleet/bootstrap/playbook
readonly LOCKDOWN_FACT=/etc/ansible/facts.d/fleet_lockdown.fact
readonly CONSOLE_PASSWORD_FILE=/run/fleet/console-password
readonly UPDATER_SETTINGS_FILE=/etc/fleet/updater.json
readonly UPDATER_STATE_FILE=/var/lib/fleet/updater/state.json
readonly INSTALLED_FILE=/var/lib/fleet/app/status/installed.json # Written together with the state, for the page in Fleet

readonly PORT_PATTERN='^[1-9][0-9]{0,4}$'
# Stricter than the roles, because a hostname cannot end with a hyphen.
readonly NAME_PATTERN='^[a-z][a-z0-9-]{0,61}[a-z0-9]$'
readonly LOCATION_PATTERN='^[a-z0-9]{3}$'
readonly VERSION_PATTERN='^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$'
readonly USER_PATTERN='^[a-z_][a-z0-9_-]{0,31}$'
readonly DOMAIN_PATTERN='^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$'
readonly ROLES_PATTERN='^[a-z]{3}(,[a-z]{3})*$'
readonly TIMEZONE_PATTERN='^[A-Za-z0-9_+/-]+$'
readonly ADDRESS_PATTERN='^[0-9.]+$|:'
readonly TAILNET_PATTERN='^100\.[0-9.]+$'
readonly LOGIN_PATTERN='^[A-Za-z0-9._%+@-]+$'
readonly AUTH_KEY_PATTERN='^tskey-[A-Za-z0-9-]+$'
readonly DOKPLOY_KEY_PATTERN='^[A-Za-z0-9_-]{16,}$'
readonly PUBLIC_KEY_PATTERN='^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/=]+( .*)?$'

say() { printf '%s\n' "$*"; }
current_step="" is_failure_explained=false
step() { current_step=$*; printf '\n== %s\n' "$*"; }
warn() { printf 'Warning: %s\n' "$*" >&2; }
die() { is_failure_explained=true; printf 'Error: %s\n' "$*" >&2; exit 1; }
matches() { [[ $1 =~ $2 ]]; }
is_port() { matches "$1" "$PORT_PATTERN" && [ "$1" -le 65535 ]; }
quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# --- Options

initial_port=$DEFAULT_SSH_PORT
playbook=central
playbook_given=false
build=false
allow_downgrade=false
pulse=false
logs=false
lockdown=false
accept_suggestions=false
name="" location="" admin_user="" domain="" roles="" timezone="" owner_login="" given_ssh_port=""
admin_key_file="" auth_key_file="" dokploy_key_file="" sudo_password_file="" ssh_identity="" target=""
domain_given=false roles_given=false
ssh_options=()
connection_arguments="" # The options that a later command needs too

while [ $# -gt 0 ]; do
  case "$1" in
    -p | --name | --location | --admin-user | --domain | --roles | --timezone | --owner-login | --fleet-ssh-port | \
      --admin-key-file | --tailscale-auth-key | --dokploy-key-file | --sudo-password-file | --ssh-identity | --ssh-option)
      [ $# -ge 2 ] || die "$1 needs a value"
      ;;
  esac
  case "$1" in
    -h | --help) usage; exit 0 ;;
    -p) initial_port=$2; shift ;;
    --machine-only) playbook=machine playbook_given=true ;;
    --central) playbook=central playbook_given=true ;;
    --build) build=true ;;
    --pulse) pulse=true ;;
    --logs) logs=true ;;
    --allow-downgrade) allow_downgrade=true ;;
    --lockdown) lockdown=true ;;
    --yes) accept_suggestions=true ;;
    --name) name=$2; shift ;;
    --location) location=$2; shift ;;
    --admin-user) admin_user=$2; shift ;;
    --domain) domain=$2 domain_given=true; shift ;;
    --roles) roles=$2 roles_given=true; shift ;;
    --timezone) timezone=$2; shift ;;
    --owner-login) owner_login=$2; shift ;;
    --fleet-ssh-port) given_ssh_port=$2; shift ;;
    --admin-key-file) admin_key_file=$2; shift ;;
    --tailscale-auth-key) auth_key_file=$2; shift ;;
    --dokploy-key-file) dokploy_key_file=$2; shift ;;
    --sudo-password-file) sudo_password_file=$2; shift ;;
    --ssh-identity) ssh_identity=$2 connection_arguments="$connection_arguments $1 $(quote "$2")"; shift ;;
    --ssh-option) ssh_options+=(-o "$2") connection_arguments="$connection_arguments $1 $(quote "$2")"; shift ;;
    -*) usage >&2; die "unknown option $1" ;;
    *) [ -z "$target" ] || die "only one machine at a time"; target=$1 ;;
  esac
  shift
done

# Remembers, per machine, which user to come back as. The first run turns off the login it started with.
state_dir=${XDG_STATE_HOME:-$HOME/.local/state}/fleet

# find_by_name <name>: the address a machine was set up at. A name can be there twice, after a reinstall or a run over the
# tailnet: the newest counts, and a public address first, because lockdown looks at it from outside.
find_by_name() {
  local file addresses
  [ -d "$state_dir" ] || return 0
  # shellcheck disable=SC2012 # the file names have no special characters
  addresses=$(ls -t "$state_dir" 2> /dev/null | while IFS= read -r file; do
    if grep -qx "name=$1" "$state_dir/$file"; then sed -n 's/^address=//p' "$state_dir/$file"; fi
  done)
  { printf '%s\n' "$addresses" | grep -E "$ADDRESS_PATTERN" | grep -vE '^(100\.|fd7a:115c:a1e0:)' || true; printf '%s\n' "$addresses"; } | sed -n 1p
}

[ -n "$target" ] || { usage >&2; exit 1; }
if [ "$lockdown" = true ] && matches "$target" "$NAME_PATTERN"; then
  address=$(find_by_name "$target")
  [ -n "$address" ] || die "this workstation knows no machine called $target. Give it as root@<ip>, as when you set it up"
  target=root@$address
fi
matches "$target" '^[A-Za-z0-9_.-]+@[A-Za-z0-9_.:-]+$' || die "give the machine as root@<ip>"
login_user=${target%%@*}
target_host=${target#*@}
is_port "$initial_port" || die "-p needs a port number"
if [ "$playbook" = machine ]; then
  [ "$build" = false ] || die "--build has no use with --machine-only"
  [ "$pulse" = false ] || die "--pulse has no use with --machine-only"
  [ "$logs" = false ] || die "--logs has no use with --machine-only. Fleet sets that up itself, or write fleet_log_servers and fleet_log_write_token_file in $ANSWERS_FILE"
elif [ "$roles_given" = true ]; then
  die "--roles is only for --machine-only. The Fleet host always has the role mgt"
fi

[ "$lockdown" = false ] || [ -z "$owner_login" ] || die "--owner-login has no use with --lockdown. Run install.sh once without --lockdown"

[ "$lockdown" = false ] || [ "$pulse" = false ] || die "--pulse has no use with --lockdown. Run install.sh once without --lockdown"
[ "$lockdown" = false ] || [ "$logs" = false ] || die "--logs has no use with --lockdown. Run install.sh once without --lockdown"
[ -z "$dokploy_key_file" ] || [ "$pulse" = true ] || die "--dokploy-key-file is only for --pulse"

# check_answer <option> <value> <pattern>: an empty value is fine here and is asked for later
check_answer() { [ -z "$2" ] || matches "$2" "$3" || die "$1 is not valid: $2"; }
check_answer --name "$name" "$NAME_PATTERN"
check_answer --location "$location" "$LOCATION_PATTERN"
check_answer --admin-user "$admin_user" "$USER_PATTERN"
[ "$admin_user" != root ] || die "--admin-user cannot be root, because root login is turned off"
check_answer --domain "$domain" "$DOMAIN_PATTERN"
check_answer --roles "$roles" "$ROLES_PATTERN"
check_answer --timezone "$timezone" "$TIMEZONE_PATTERN"
check_answer --owner-login "$owner_login" "$LOGIN_PATTERN"

fleet_ssh_port=${given_ssh_port:-$DEFAULT_FLEET_SSH_PORT} fleet_port=$DEFAULT_FLEET_PORT panel_port=$DEFAULT_PANEL_PORT pulse_port=$DEFAULT_PULSE_PORT
# check_port <setting> <port> <ports of others> <what to do about it>
check_port() {
  is_port "$2" || die "$1 must be a port number from 1 to 65535, not \"$2\". Nothing was changed. $4"
  case " $3 " in
    *" $2 "*) die "$1 cannot be $2, because another service of the machine uses that port. Nothing was changed. $4" ;;
  esac
}
# check_ports <what to do about it>. The base role checks the same, for runs without this script.
check_ports() {
  check_port fleet_app_serve_port "$fleet_port" "$USED_PORTS" "$1"
  check_port fleet_dokploy_panel_serve_port "$panel_port" "$USED_PORTS $fleet_port" "$1"
  check_port fleet_pulse_serve_port "$pulse_port" "$USED_PORTS $fleet_port $panel_port" "$1"
  check_port fleet_ssh_port "$fleet_ssh_port" "$USED_PORTS $fleet_port $panel_port $pulse_port" "$1"
}
readonly CHANGE_OPTION="Give another one with --fleet-ssh-port"
# The Serve ports of a machine that is set up are not known yet.
[ -z "$given_ssh_port" ] || check_port fleet_ssh_port "$given_ssh_port" "$USED_PORTS" "$CHANGE_OPTION"

[ -z "$admin_key_file" ] || [ -r "$admin_key_file" ] || die "cannot read $admin_key_file"
[ -z "$ssh_identity" ] || [ -r "$ssh_identity" ] || die "cannot read $ssh_identity"

# An environment variable with the same name would stay one, and pass the secret on to every program started here.
unset auth_key dokploy_key sudo_password
auth_key=""
if [ -n "$auth_key_file" ]; then
  case "$auth_key_file" in tskey-*) die "--tailscale-auth-key needs a file that holds the key, not the key itself, which other users could see in ps" ;; esac
  # Not tested with -r first, so that <(command) works too.
  auth_key=$(tr -d '[:space:]' < "$auth_key_file") || die "cannot read $auth_key_file"
  matches "$auth_key" "$AUTH_KEY_PATTERN" || die "$auth_key_file does not hold a Tailscale auth key"
fi

dokploy_key=""
if [ -n "$dokploy_key_file" ]; then
  # Also for <(command), like the auth key.
  dokploy_key=$(tr -d '[:space:]' < "$dokploy_key_file") || die "cannot read the file given with --dokploy-key-file"
  matches "$dokploy_key" "$DOKPLOY_KEY_PATTERN" || die "the file given with --dokploy-key-file does not hold an API key of Dokploy"
fi

sudo_password="" sudo_needs_password=false sudo_messages="2> /dev/null"
if [ -n "$sudo_password_file" ]; then
  # Only for a real file, so that <(command) works too.
  if [ -f "$sudo_password_file" ]; then
    # shellcheck disable=SC2012 # stat has other options on macOS, and only the mode is read
    case "$(ls -ldL -- "$sudo_password_file" | cut -c 5-10)" in
      *r*) die "other users can read $sudo_password_file. Run: chmod 600 $(quote "$sudo_password_file")" ;;
    esac
  fi
  sudo_password=$(cat < "$sudo_password_file") || die "cannot read the file given with --sudo-password-file"
  case "$sudo_password" in
    "") die "the file given with --sudo-password-file is empty" ;;
    *$'\r'*) die "the file given with --sudo-password-file has Windows line endings" ;;
    *$'\n'*) die "the file given with --sudo-password-file must hold the password on one line and nothing else" ;;
  esac
fi

for tool in git ssh ssh-keygen; do
  command -v "$tool" > /dev/null || die "$tool is needed on this workstation"
done
repository=$(cd "$(dirname "$0")/.." && pwd)
git -C "$repository" rev-parse --verify --quiet HEAD > /dev/null || die "run this from a git clone of Fleet"

# --- SSH

work_dir=$(mktemp -d /tmp/fleet.XXXXXX) # Short, because macOS limits the length of a control socket's path.
control_socket=$work_dir/ssh
known_hosts_file=$HOME/.ssh/known_hosts
connection_user="" connection_host="" connection_port="" sudo=""
run_started=false
terminal_settings="" # Set only while a password is typed

close_connection() {
  if [ -S "$control_socket" ]; then
    ssh -F /dev/null -o ControlPath="$control_socket" -O exit fleet 2> /dev/null || true
  fi
  rm -f "$control_socket"
}
# shellcheck disable=SC2329 # called by the trap
leave() {
  local code=$?
  # macOS's bash 3.2 leaves the terminal silent after Ctrl-C at a hidden question.
  [ -z "$terminal_settings" ] || stty "$terminal_settings" || true
  close_connection
  rm -rf "$work_dir"
  # A command that failed ends the script through set -e, with at most its own message.
  if [ "$code" -ne 0 ] && [ "$code" -lt 128 ] && [ "$is_failure_explained" = false ]; then
    printf 'Error: "%s" failed with exit code %s. Fix it, then run the same command again\n' "$current_step" "$code" >&2
  elif [ "$code" -eq "$SSH_LOST" ]; then
    printf 'Error: the connection to the machine was lost. Run the same command again\n' >&2
  fi
  if [ "$run_started" = true ] && [ "$lockdown" = true ]; then
    say ""
    say "Lockdown is NOT confirmed. Unless you run the same command again now, the machine opens SSH again by itself."
  elif [ "$run_started" = true ]; then
    say ""
    say "The setup continues on the machine. Run the same command again to reconnect."
  fi
  exit "$code"
}
trap leave EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

mkdir -p "$state_dir"
if [ -n "$ssh_identity" ]; then
  known_hosts_file=$state_dir/known_hosts
  ssh_options+=(-F /dev/null -i "$ssh_identity" -o IdentitiesOnly=yes -o IdentityAgent=none
    -o UserKnownHostsFile="$known_hosts_file")
fi
ssh_options+=(-o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)

# The same host key is expected on port 22, on Fleet's SSH port and on the Tailscale address, so all are checked
# under one name. Without this, ssh would ask about an "unknown" host again for each of them.
resolved_name=$(ssh "${ssh_options[@]}" -G "$login_user@$target_host" 2> /dev/null |
  awk '$1 == "hostname" {host = $2} $1 == "hostkeyalias" {alias = $2} END {print (alias != "" && alias != "none") ? alias : host}')
host_key_name=${resolved_name:-$target_host}
ssh_options+=(-o HostKeyAlias="$host_key_name")
memory_file=$state_dir/$(printf '%s' "$host_key_name" | tr -c 'A-Za-z0-9.-' '_')

remembered() { sed -n "s/^$1=//p" "$memory_file" 2> /dev/null || true; }
remember() {
  printf 'admin_user=%s\ntailnet_address=%s\nname=%s\naddress=%s\nssh_ports=%s\n' \
    "$admin_user" "$1" "$name" "$target_host" "$fleet_ssh_ports" > "$memory_file"
}

# Every port on which the normal SSH server may answer, the likeliest first. Two while a run changes the port.
fleet_ssh_ports=""
is_fleet_ssh_port() { case " $fleet_ssh_ports " in *" $1 "*) ;; *) return 1 ;; esac; }
add_fleet_ssh_port() { is_fleet_ssh_port "$1" || fleet_ssh_ports="${fleet_ssh_ports:+$fleet_ssh_ports }$1"; }
for known_port in $given_ssh_port $(remembered ssh_ports); do
  if is_port "$known_port"; then add_fleet_ssh_port "$known_port"; fi
done
[ -n "$fleet_ssh_ports" ] || fleet_ssh_ports=$fleet_ssh_port

# has_passed <seconds> <since>: counts everything that took time since then, the pauses as well as the logins
has_passed() { [ $((SECONDS - $2)) -ge "$1" ]; }

# run_login <ssh options and command>: keeps what ssh says in "error", and that with the details of -v in "details".
# To files, because a shared connection stays open and would keep a pipe from closing.
run_login() {
  local code=0
  ssh -v "$@" < /dev/null > "$work_dir/output" 2> "$work_dir/details" || code=$?
  grep -vE '^(debug|OpenSSH_)' "$work_dir/details" > "$work_dir/error" || true
  return "$code"
}

# An SSH server that has too many logins under way, such as those of bots, drops new ones before it says who it is
# (MaxStartups), and from an address with refused logins (PerSourcePenalties). It has then not looked at any key. ssh names that stage only with -v when the server closed in an orderly way.
was_dropped() { grep -qE '^(kex|ssh)_exchange_identification' "$work_dir/error"; }
was_refused() { grep -qiE 'permission denied \(|too many authentication failures' "$work_dir/error"; }
# wait_after_drop <since> <number of the attempt>: fails when it has been tried for long enough
wait_after_drop() {
  ! has_passed "$DROPPED_LOGIN_SECONDS" "$1" || return 1
  if [ "$2" -eq 1 ]; then
    say "The connection ended before a login: $(tail -n 1 "$work_dir/error" | tr -d '\r')"
    say "An SSH server does this when many logins fail, those of bots or your own. Trying for $DROPPED_LOGIN_SECONDS seconds"
  fi
  sleep "$RECONNECT_PAUSE_SECONDS"
}

readonly LOGIN_WORKED=0 LOGIN_REFUSED=1 LOGIN_UNREACHABLE=2
# try_login <user> <host> <port> any|key: opens the shared connection. "key" never asks for a password.
try_login() {
  local code attempt=0 started=$SECONDS method=()
  attempted_port=$3
  if [ "$4" = key ]; then method=(-o PreferredAuthentications=publickey); fi
  close_connection
  while true; do
    code=0 attempt=$((attempt + 1))
    run_login "${ssh_options[@]}" ${method[@]+"${method[@]}"} -o ControlMaster=yes -o ControlPersist=yes -o ControlPath="$control_socket" \
      -p "$3" "$1@$2" true || code=$?
    if [ "$code" -ne "$SSH_LOST" ] || ! was_dropped || ! wait_after_drop "$started" "$attempt"; then break; fi
  done
  if [ "$code" -eq 0 ]; then
    connection_user=$1 connection_host=$2 connection_port=$3 sudo=""
    [ "$1" = root ] || sudo="sudo -n"
    return "$LOGIN_WORKED"
  fi
  if [ "$code" -ne "$SSH_LOST" ]; then
    cat "$work_dir/output" "$work_dir/error" >&2
    die "logged in as $1, but the machine would not run a command. Log in by hand once and follow what it says, or use another user"
  fi
  if grep -qiE 'host key verification failed|identification has changed' "$work_dir/error"; then
    cat "$work_dir/error" >&2
    # Without a terminal, or after "no", ssh ends in the same way for a key that it has never seen.
    grep -qi 'identification has changed' "$work_dir/error" ||
      die "this workstation does not know the SSH host key of the machine, and nobody confirmed it. Run the same command in a terminal and compare the fingerprint. If the machine was set up with --ssh-identity or --ssh-option, give the same options again"
    die "the machine's SSH host key is not the expected one. If you reinstalled it, run: ssh-keygen -R '$host_key_name' -f '$known_hosts_file'"
  fi
  if was_refused; then return "$LOGIN_REFUSED"; fi
  return "$LOGIN_UNREACHABLE"
}

# try_ports <host> [another port]: as the admin user
try_ports() {
  local code port
  for port in $fleet_ssh_ports ${2:-}; do
    code=0
    try_login "$admin_user" "$1" "$port" key || code=$?
    [ "$code" -eq "$LOGIN_UNREACHABLE" ] || return "$code"
  done
  return "$LOGIN_UNREACHABLE"
}

# try_admin: the ways in as the admin user. Stops at the first refusal, because fail2ban counts those.
try_admin() {
  local code host hosts=$target_host known_address
  [ -n "$admin_user" ] || return "$LOGIN_UNREACHABLE"
  # A login over the public address proves nothing about a lockdown.
  [ "$lockdown" = false ] || hosts=""
  known_address=$(remembered tailnet_address)
  if matches "$known_address" "$TAILNET_PATTERN"; then hosts="$hosts $known_address"; fi
  for host in $hosts; do
    code=0
    # On the tailnet, 22 is Tailscale SSH, the only way in after a lockdown with fleet_sshd_mode off.
    try_ports "$host" "$DEFAULT_SSH_PORT" || code=$?
    [ "$code" -eq "$LOGIN_UNREACHABLE" ] || return "$code"
  done
  return "$LOGIN_UNREACHABLE"
}

known_admin=$(remembered admin_user)
known_admin_refused=false
refused_user=$login_user attempted_port=""
connect_once() {
  local code=0
  if [ -n "$known_admin" ] && [ "$known_admin_refused" = false ]; then
    local given_admin=$admin_user
    [ -n "$admin_user" ] || admin_user=$known_admin
    try_admin && return || code=$?
    if [ "$code" -eq "$LOGIN_REFUSED" ]; then
      known_admin_refused=true
      # See below: root is closed on this machine, and one more refusal could mean a ban.
      if is_fleet_ssh_port "$attempted_port" && ! is_fleet_ssh_port "$initial_port"; then
        refused_user=$admin_user
        return "$LOGIN_REFUSED"
      fi
    fi
    code=0
    # The machine was probably reinstalled, so what is remembered about it no longer counts.
    admin_user=$given_admin
  fi
  # Set up earlier from another workstation? Only then does Fleet's port answer, and root is closed. So the admin user
  # is tried there first, and root not at all: fail2ban counts one refused root login as 3, and bans after 5.
  if [ -z "$known_admin" ] && [ "$initial_port" != "$fleet_ssh_port" ]; then
    local likely_admin=${admin_user:-$(id -un)}
    if matches "$likely_admin" "$USER_PATTERN" && [ "$likely_admin" != root ]; then
      try_login "$likely_admin" "$target_host" "$fleet_ssh_port" key || code=$?
      if [ "$code" -eq "$LOGIN_WORKED" ]; then admin_user=$likely_admin; fi
      if [ "$code" -eq "$LOGIN_REFUSED" ]; then refused_user=$likely_admin; fi
      [ "$code" -eq "$LOGIN_UNREACHABLE" ] || return "$code"
      code=0
    fi
  fi
  try_login "$login_user" "$target_host" "$initial_port" any || code=$?
  return "$code"
}

connect() {
  local code is_first_try=true started=$SECONDS
  while true; do
    code=0
    connect_once || code=$?
    case "$code" in
      "$LOGIN_WORKED") return ;;
      "$LOGIN_REFUSED")
        cat "$work_dir/error" >&2
        die "$refused_user@$target_host refused the login. If the machine was set up before, give your user on it with --admin-user, and its SSH port with --fleet-ssh-port if that is not $DEFAULT_FLEET_SSH_PORT. A second refused root login can ban this workstation for 30 minutes"
        ;;
    esac
    # Only silence is tried again, never a refused login.
    if has_passed "$FIRST_ANSWER_SECONDS" "$started"; then
      cat "$work_dir/error" >&2
      die "$target_host does not answer on port $initial_port. After refused logins, its fail2ban may have banned this workstation for 30 minutes"
    fi
    [ "$is_first_try" = false ] || say "No answer yet. The machine may be starting or restarting. Trying for $((FIRST_ANSWER_SECONDS / 60)) minutes"
    is_first_try=false
    sleep "$RECONNECT_PAUSE_SECONDS"
  done
}

# After a restart or a dropped connection. Which login works depends on how far the run is: root until the
# sshd role, the admin user from the user role on. So at most one of the two is refused.
reconnect() {
  local root_code admin_code started=$SECONDS limit=$RECONNECT_SECONDS
  # A lockdown ends below, by its own times.
  [ "$lockdown" = false ] || limit=$((limit + (undo_minutes + RESTART_MINUTES) * 60))
  until has_passed "$limit" "$started"; do
    if [ "$lockdown" = true ]; then
      if has_passed $((undo_minutes * 60)) "$started" && find_ended_lockdown; then return; fi
      if has_passed $(((undo_minutes + RESTART_MINUTES) * 60)) "$started"; then lockdown_unconfirmed; fi
    fi
    admin_code=0 root_code=0
    if [ "$connection_user" = "$admin_user" ]; then
      try_admin && return || admin_code=$?
      # With -p, only the port it started with answers until the sshd role has run.
      if [ "$admin_code" -eq "$LOGIN_UNREACHABLE" ] && [ "$login_user" = "$admin_user" ] && [ "$lockdown" = false ]; then
        try_login "$login_user" "$target_host" "$initial_port" key && return || admin_code=$?
      fi
    else
      try_login "$login_user" "$target_host" "$initial_port" key && return || root_code=$?
      if [ "$root_code" -eq "$LOGIN_REFUSED" ]; then
        try_admin && return || admin_code=$?
      else
        # With -p, the port it started with is closed once the sshd role has run. Fleet's port then answers.
        try_ports "$target_host" && return || admin_code=$?
      fi
    fi
    if [ "$admin_code" -eq "$LOGIN_REFUSED" ]; then
      cat "$work_dir/error" >&2
      [ "$lockdown" = false ] || lockdown_unconfirmed
      die "the machine refuses the login. Run the same command again in a moment"
    fi
    sleep "$RECONNECT_PAUSE_SECONDS"
  done
  die "the machine did not come back within $((RECONNECT_SECONDS / 60)) minutes. Look at its console"
}

# -T, because with a forced terminal in ~/.ssh/config the machine would repeat the input on the screen.
remote() { # remote <command line>: as the login user. Input is passed on
  ssh -T "${ssh_options[@]}" -o ControlPath="$control_socket" -p "$connection_port" "$connection_user@$connection_host" "$1"
}
# The sudo password goes ahead of the input, because arguments are visible in ps. The remote shell takes that line itself:
# sudo reads it only when it wants a password, and otherwise it would become input of the command, such as the answers file.
# Without a terminal, sudo remembers a login per parent process, so the same shell must start both. The exit keeps bash
# from replacing itself with the last sudo, which would then have another parent.
remote_root() { # remote_root <command line>: as root. Input is passed on
  if [ "$sudo_needs_password" = false ] || [ "$connection_user" != "$login_user" ]; then
    remote "$sudo bash -c $(quote "$1")"
    return
  fi
  local with_password
  # Without the line break, the connection broke on the way. Sending what did arrive would count as a wrong password.
  with_password="unset password
    IFS= read -r password || exit $SSH_LOST
    printf '%s\n' \"\$password\" | sudo -S -p '' -v $sudo_messages || exit $SUDO_REFUSED
    unset password
    sudo -n bash -c $(quote "$1")
    exit \$?"
  { printf '%s\n' "$sudo_password"; cat; } | remote "bash -c $(quote "$with_password")"
}
# With bash, because that is what remote_root needs. A machine can allow only some commands without a password.
can_use_sudo() { [ -z "$sudo" ] || remote "$sudo bash -c true" < /dev/null; }
# Only the last line, because some providers print a greeting from .bashrc, also when no terminal is there.
read_remote() { remote_root "$1" < /dev/null | tail -n 1; }

# --- Questions

# ask <question> <suggestion> <pattern> <option name>: sets $answer
ask() {
  local typed
  while true; do
    answer=$2
    if [ "$accept_suggestions" = false ]; then
      printf '%s%s: ' "$1" "${2:+ [$2]}"
      IFS= read -r typed || die "no answer for: $1. Use $4"
      answer=${typed:-$2}
    fi
    if matches "$answer" "$3"; then return; fi
    [ "$accept_suggestions" = false ] || die "there is no good suggestion for: $1. Use $4"
    say "  That does not look right. Try again."
  done
}

find_admin_keys() {
  if [ -n "$admin_key_file" ]; then
    cat "$admin_key_file"
  else
    awk 1 "$HOME"/.ssh/*.pub 2> /dev/null || true # Unlike cat, ends every file with a line break.
    ssh-add -L 2> /dev/null || true
  fi
}

# Sets $admin_keys, one per line. Braces are dropped from comments, because Ansible would read {{ as code.
choose_admin_keys() {
  local reply
  while true; do
    admin_keys=$(find_admin_keys | tr -d '\r{}' | tr -cd '\n\t\040-\176' | grep -E "$PUBLIC_KEY_PATTERN" | awk '!seen[$2]++' || true)
    if [ -n "$admin_keys" ]; then
      say "These public SSH keys will be able to log in as your user:"
      printf '%s\n' "$admin_keys" > "$work_dir/admin-keys"
      ssh-keygen -lf "$work_dir/admin-keys" | sed 's/^/  /'
      [ "$accept_suggestions" = false ] || return 0
      printf 'Use these keys? [Y/n]: '
      IFS= read -r reply || die "no answer about the SSH keys. Use --yes"
      case "$reply" in "" | y | Y | yes) return 0 ;; esac
    else
      say "No public SSH key was found."
      [ "$accept_suggestions" = false ] || die "use --admin-key-file"
    fi
    printf 'File with the public keys to use: '
    IFS= read -r admin_key_file || die "no SSH key to use. Use --admin-key-file"
    [ -r "$admin_key_file" ] || { say "  Cannot read that file."; admin_key_file=/dev/null; }
  done
}

suggested() { sed -n "s/^$1=//p" "$work_dir/suggestions"; }

local_timezone() {
  local zone
  zone=$(readlink /etc/localtime 2> /dev/null | sed -n 's#.*/zoneinfo/##p')
  if matches "$zone" "$TIMEZONE_PATTERN"; then printf '%s' "$zone"; else printf 'America/Chicago'; fi
}

ask_questions() {
  local answer detected_city role_list
  if [ -z "$name" ]; then
    ask "Name of the machine, permanent and also its hostname" "$(suggested name)" "$NAME_PATTERN" --name
    name=$answer
  fi
  if [ -z "$location" ]; then
    detected_city=$(suggested detected_city)
    [ -z "$detected_city" ] || say "Detected from IP: $detected_city (IP Geolocation by DB-IP, https://db-ip.com)"
    ask "Location code, the last 3 characters of the city's UN/LOCODE, such as nyc" "$(suggested location)" "$LOCATION_PATTERN" --location
    location=$answer
  fi
  if [ -z "$admin_user" ]; then
    local own_name
    own_name=$(id -un)
    if ! matches "$own_name" "$USER_PATTERN" || [ "$own_name" = root ]; then own_name=""; fi
    ask "Your username on the machine" "$own_name" "$USER_PATTERN" --admin-user
    [ "$answer" != root ] || die "your username cannot be root, because root login is turned off"
    admin_user=$answer
  fi
  if [ "$domain_given" = false ]; then
    if [ "$playbook" = central ]; then
      ask "Base domain, such as example.dev" "" "$DOMAIN_PATTERN" --domain
    else
      ask "Base domain, such as example.dev (empty for none)" "" "^$|$DOMAIN_PATTERN" --domain
    fi
    domain=$answer
  fi
  if [ "$playbook" = central ]; then
    roles=mgt
  elif [ "$roles_given" = false ]; then
    ask "Role codes, such as app or app,prx. Only these two open ports 80 and 443 (empty for none)" "" "^$|$ROLES_PATTERN" --roles
    roles=$answer
  fi
  [ -n "$timezone" ] || timezone=$(local_timezone)
  role_list=$(printf '%s' "$roles" | sed 's/,/, /g')

  {
    say "# Written by install.sh. Change a setting here, then run install.sh again. All settings are explained in"
    say "# bootstrap.example.yml in the Fleet repository."
    say "fleet_name: \"$name\""
    say "fleet_location: \"$location\""
    say "fleet_base_domain: \"$domain\""
    say "fleet_timezone: \"$timezone\""
    say "fleet_roles: [$role_list]"
    say "fleet_admin_user: \"$admin_user\""
    say "fleet_owner_login: \"$owner_login\""
    say "fleet_ssh_port: $fleet_ssh_port"
    say "fleet_admin_ssh_keys:"
    printf '%s\n' "$admin_keys" | sed "s/'/''/g; s/^/  - '/; s/\$/'/"
  } > "$work_dir/answers.yml"
  say ""
  say "Name $name, location $location, user $admin_user, domain ${domain:-none}, roles ${roles:-none}, timezone $timezone"
}

# --- Steps

warn_about_uncommitted_changes() {
  local changes
  changes=$(git -C "$repository" status --porcelain -- bootstrap)
  if [ -n "$changes" ]; then
    warn "bootstrap/ has changes that are not committed. They are NOT used, only the last commit is:"
    printf '%s\n' "$changes" >&2
  fi
}

# is_older <version> <version>: compares X.Y.Z by number, so 0.9.0 is older than 0.10.0
is_older() {
  local IFS=.
  # shellcheck disable=SC2086 # split at the dots
  set -- $1 $2
  [ "$1" -eq "$4" ] || { [ "$1" -lt "$4" ]; return; }
  [ "$2" -eq "$5" ] || { [ "$2" -lt "$5" ]; return; }
  [ "$3" -lt "$6" ]
}

# On one line: the version of the setup that installed the fleet program, and the version of Fleet that runs. The button
# and "Go back" change only the second. 0.0.0 stands for one that was never there, and "unreadable" for one whose file is
# damaged, or missing although another file shows that Fleet was installed.
# An empty settings file alone is what a power failure during a first setup leaves, so it counts as not there.
read_installed_versions() {
  read_remote "setup=\$(sed -n 's/.*\"setupVersion\": \"\\([^\"]*\\)\".*/\\1/p' $UPDATER_SETTINGS_FILE 2> /dev/null)
    current=\$(sed -n '/\"current\": {/,/}/s/.*\"version\": \"\\([^\"]*\\)\".*/\\1/p' $UPDATER_STATE_FILE 2> /dev/null)
    if [ -e $UPDATER_STATE_FILE ] || [ -e $INSTALLED_FILE ]; then current=\${current:-unreadable}; fi
    if [ -s $UPDATER_SETTINGS_FILE ] || [ -n \"\$current\" ]; then setup=\${setup:-unreadable}; fi
    echo \"\${setup:-0.0.0} \${current:-0.0.0}\""
}

# Comes before copy_bootstrap, which is the first change to the machine. The fleet_app role checks the same again, for
# runs without this script.
stop_before_downgrade() {
  local own_version wanted_version saved_version installed_versions setup_version current_version newer_version=""
  [ "$allow_downgrade" = false ] || return 0
  # From the commit, because that is what is copied.
  own_version=$(git -C "$repository" show HEAD:./bootstrap/VERSION)
  matches "$own_version" "$VERSION_PATTERN" || die "bootstrap/VERSION has no version such as 1.2.3"
  installed_versions=$(read_installed_versions)
  setup_version=${installed_versions% *} current_version=${installed_versions#* }
  if ! matches "$setup_version" "$VERSION_PATTERN" || ! matches "$current_version" "$VERSION_PATTERN"; then
    die "cannot tell which version of Fleet is on the machine, because $UPDATER_SETTINGS_FILE or $UPDATER_STATE_FILE is missing or damaged. Nothing was changed. Read \"When something is wrong\" in docs/operations.md"
  fi
  # fleet_version can name a newer release than the one of this clone.
  wanted_version=$own_version
  saved_version=$(saved_answer fleet_version)
  if matches "$saved_version" "$VERSION_PATTERN" && is_older "$own_version" "$saved_version"; then wanted_version=$saved_version; fi

  if is_older "$own_version" "$setup_version"; then newer_version=$setup_version; fi
  if is_older "$wanted_version" "$current_version"; then newer_version=$current_version; fi
  if [ -n "$newer_version" ]; then
    die "this clone has Fleet $own_version, which is older than Fleet $newer_version on the machine. Nothing was changed. Update the clone with: git pull. To install the older version on purpose, read \"Downgrading\" in docs/operations.md, then add --allow-downgrade"
  fi
}

copy_bootstrap() {
  step "Copying bootstrap/ at commit $(git -C "$repository" rev-parse --short HEAD)"
  git -C "$repository" archive --format=tar HEAD bootstrap | remote_root "
    set -e
    umask 022
    rm -rf $REMOTE_DIR/incoming
    mkdir -p $REMOTE_DIR/incoming
    tar -x --no-same-owner --no-same-permissions -C $REMOTE_DIR/incoming
    rm -rf $REMOTE_DIR/source
    mv $REMOTE_DIR/incoming/bootstrap $REMOTE_DIR/source
    rmdir $REMOTE_DIR/incoming"
}

# Only for --build. bootstrap/ itself uses nothing from outside it, so the app's source goes to a folder of its own.
copy_app_source() {
  step "Copying the source of the app at commit $(git -C "$repository" rev-parse --short HEAD)"
  git -C "$repository" archive --format=tar HEAD | remote_root "
    set -e
    umask 022
    rm -rf $REMOTE_DIR/app-source
    mkdir -p $REMOTE_DIR/app-source
    tar -x --no-same-owner --no-same-permissions -C $REMOTE_DIR/app-source"
}

# Fleet's releases come from the repository that this clone comes from. Prints nothing when it is not on GitHub.
find_repository() {
  git -C "$repository" remote get-url origin 2> /dev/null |
    sed -nE 's#^(https://([^/@]*@)?github\.com/|(ssh://)?git@github\.com[:/])([A-Za-z0-9-]+/[A-Za-z0-9._-]+)$#\4#p' | sed 's/\.git$//'
}

save_answers() {
  remote_root "
    set -e
    umask 077
    install -d -m 755 $(dirname "$ANSWERS_FILE")
    cat > $ANSWERS_FILE.new
    mv $ANSWERS_FILE.new $ANSWERS_FILE" < "$work_dir/answers.yml"
}

# The run turns off root and passwords, so first prove that one of the chosen keys can log in from here.
# This also gives a way back in without a password when the machine restarts halfway.
prove_key_login() {
  local used attempt=1 started
  # shellcheck disable=SC2016 # expanded by the remote shell
  printf '%s\n' "$admin_keys" | remote 'umask 077
    mkdir -p ~/.ssh
    file=~/.ssh/authorized_keys
    touch "$file"
    [ -z "$(tail -c 1 "$file")" ] || echo >> "$file"
    while read -r type key comment; do
      grep -qF "$key" "$file" || printf "%s %s %s\n" "$type" "$key" "$comment" >> "$file"
    done'
  started=$SECONDS
  until run_login "${ssh_options[@]}" -o ControlPath=none -o PreferredAuthentications=publickey \
    -p "$connection_port" "$connection_user@$connection_host" true; do
    # Only a server that has not got as far as looking at a key is asked again, because fail2ban counts refused ones.
    if was_refused || grep -q 'SSH2_MSG_SERVICE_ACCEPT received' "$work_dir/details"; then
      die "none of the chosen SSH keys can log in from this workstation. Nothing was changed except $connection_user's authorized_keys"
    fi
    if ! wait_after_drop "$started" "$attempt"; then
      cat "$work_dir/error" >&2
      die "every new connection ended before a login for $DROPPED_LOGIN_SECONDS seconds, so the chosen SSH keys could not be tried. Nothing was changed except $connection_user's authorized_keys. Run the same command again in 10 minutes"
    fi
    attempt=$((attempt + 1))
  done
  used=$(sed -n 's/.*Server accepts key:.*\(SHA256:[A-Za-z0-9+/=]*\).*/\1/p' "$work_dir/details" | tail -n 1)
  if ! ssh-keygen -lf "$work_dir/admin-keys" | grep -qF "${used:-unknown}"; then
    die "this workstation logs in with a key that is not among the chosen ones ($used), so it would be locked out. Choose that key too"
  fi
}

follow_run() {
  local code offset
  : > "$work_dir/log"
  run_started=true
  while true; do
    offset=$(($(wc -c < "$work_dir/log")))
    code=0
    remote_root "bash $REMOTE_SCRIPTS/follow.sh $offset" < /dev/null | tee -a "$work_dir/log" || code=${PIPESTATUS[0]}
    # Above 128 means that ssh itself was killed here on the workstation.
    if [ "$code" -le 128 ]; then break; fi
    say ""
    if [ "$lockdown" = true ]; then
      explain_lockdown_wait
    else
      say "-- Connection lost. The setup continues on the machine. Reconnecting"
    fi
    reconnect
    say "-- Connected as $connection_user"
  done
  run_started=false
  if [ "$code" -eq "$RUN_FAILED" ] && [ "$lockdown" = true ]; then lockdown_failed; fi
  if [ "$code" -eq "$RUN_FAILED" ]; then
    die "the setup failed. The reason is above and in /var/log/fleet/bootstrap.log on the machine. Fix it, then run the same command again to continue"
  fi
  [ "$code" -eq 0 ] || die "could not read the result of the setup (exit code $code)"
}

is_port_open() { # Uses bash itself, because neither nc nor timeout is always there.
  local waited=0 process
  (exec 3<> "/dev/tcp/$1/$2") 2> /dev/null &
  process=$!
  while kill -0 "$process" 2> /dev/null; do
    if [ "$waited" -ge "$PORT_CHECK_SECONDS" ]; then
      kill "$process" 2> /dev/null || true
      wait "$process" 2> /dev/null || true
      return 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
  wait "$process"
}

# Whether the address given on the command line is on the tailnet, where the ports that are closed to the internet answer.
# Also for a name, as long as the shared connection goes to it.
is_target_on_tailnet() {
  local addresses reached_address
  [ "$target_host" != "$tailnet_address" ] || return 0
  addresses=" $(remote "tailscale ip 2> /dev/null || true" < /dev/null | tr '\n' ' ') "
  case "$addresses" in *" $target_host "*) return ;; esac
  [ "$connection_host" = "$target_host" ] || return 1
  # shellcheck disable=SC2016 # expanded by the remote shell
  reached_address=$(remote 'set -- $SSH_CONNECTION; echo "$3"' < /dev/null | tail -n 1)
  [ -n "$reached_address" ] || return 1
  case "$addresses" in *" $reached_address "*) ;; *) return 1 ;; esac
}

finish() {
  local tailnet_address port open_ports="" private_ports password
  step "Checking from this workstation"
  # The run has succeeded, so an earlier port is closed now.
  fleet_ssh_ports=$fleet_ssh_port
  # A new login, as the admin user: the one this started with is now turned off.
  if ! try_admin; then
    cat "$work_dir/error" >&2
    die "the setup finished, but $admin_user cannot log in from here"
  fi
  remote "sudo -n true" < /dev/null || die "$admin_user can log in, but sudo does not work"
  say "Login as $admin_user on port $connection_port works, with sudo"

  tailnet_address=$(read_remote "tailscale ip -4 2> /dev/null | head -n 1 | grep . || echo")
  remember "$tailnet_address"

  if [ -t 1 ]; then
    password=$(read_remote "if [ -e $CONSOLE_PASSWORD_FILE ]; then cat $CONSOLE_PASSWORD_FILE && rm -f $CONSOLE_PASSWORD_FILE; else echo; fi")
    if [ -n "$password" ]; then
      say ""
      say "Password for $admin_user, only for the provider's console. Shown once: $password"
      say "Saving it is optional. To choose another at any time, run this on the machine: sudo passwd $admin_user"
      say ""
    fi
  elif remote_root "test -e $CONSOLE_PASSWORD_FILE" < /dev/null; then
    say "The console password of $admin_user is not shown here, because this output is not a terminal."
    say "Until the next restart it can be read on the machine: sudo cat $CONSOLE_PASSWORD_FILE"
  fi

  # Traefik, Dokploy's panel, Pulse, Fleet, and the last three as served on the tailnet
  private_ports="80 443 3000 7655 $fleet_port $panel_port $pulse_port 8700"
  if [ "$playbook" = central ] && is_target_on_tailnet; then
    say "$target_host is on the tailnet, so whether the ports $private_ports are closed to the internet was not checked from here."
    say "Give the public address for that"
  elif [ "$playbook" = central ]; then
    for port in $private_ports; do
      if is_port_open "$target_host" "$port"; then open_ports="$open_ports $port"; fi
    done
    [ -z "$open_ports" ] || die "these ports answer on the public address and must not:$open_ports"
    say "Ports $private_ports do not answer on $target_host"
  fi

  if [ -n "$tailnet_address" ]; then
    if try_ports "$tailnet_address" "$DEFAULT_SSH_PORT"; then
      say "Login over Tailscale works: $admin_user@$tailnet_address, port $connection_port"
    else
      say "This workstation could not log in over Tailscale ($tailnet_address). Is it on the same tailnet?"
      try_admin || return 0
    fi
  fi
}

# The mark only says that a lockdown was confirmed once.
say_whether_ssh_is_closed() {
  local answer openings
  # One line for the audit's answer, then the rules. A home network that stays open has a private source.
  answer=$(remote_root "fleet-audit --section firewall 2> /dev/null | python3 -c '
import ipaddress, json, sys
found = json.load(sys.stdin)[\"sections\"][\"firewall\"][\"ssh_openings\"]
print(\"audit:\" + found[\"status\"] + \" \" + \". \".join(found.get(\"problems\") or []))
for opening in found.get(\"value\") or []:
    if not opening[\"source\"] or not ipaddress.ip_network(opening[\"source\"], strict=False).is_private:
        print(\"  \" + opening[\"family\"] + \": \" + opening[\"rule\"])
' 2> /dev/null" < /dev/null) || answer=""
  # The shell of the user can print a greeting first.
  answer=$(printf '%s\n' "$answer" | sed -n '/^audit:/,$p')
  case "${answer%%$'\n'*}" in
    "audit:known "*) ;;
    "audit:partial "*)
      answer=${answer%%$'\n'*}
      say "Public SSH is marked as closed. This run could not check all of it: ${answer#audit:partial }"
      return ;;
    *)
      say "Public SSH is marked as closed. This run could not check it."
      return ;;
  esac
  openings=$(printf '%s\n' "$answer" | tail -n +2)
  if [ -z "$openings" ]; then
    say "Public SSH is marked as closed, and no rule of the firewall lets it in from the internet. This run did not try it from outside."
    return
  fi
  say "Public SSH is marked as closed, but the firewall lets it in from the internet with these rules, or will when it loads the file named:"
  say "$openings"
  say "Remove them on the machine. Then this closes and checks it again:"
  say "  $0 --lockdown$connection_arguments $name"
}

# read_certificate_limit <what Tailscale logged>: sets what the owner reads. The form of the message is that of Let's Encrypt:
# "too many certificates (50) already issued for "example.ts.net" in the last 168h0m0s, retry after 2030-01-02 03:04:05 UTC".
certificate_wait="" certificate_note="" certificate_limit=""
read_certificate_limit() {
  local retry_pattern='retry after ([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}):[0-9]{2} UTC'
  certificate_wait="until Let's Encrypt allows another certificate, which can take up to 7 days"
  if [[ $1 =~ $retry_pattern ]]; then
    certificate_wait="until ${BASH_REMATCH[1]} UTC"
    # Each refusal has a time of its own, worked out from the requests so far.
    certificate_note=" Let's Encrypt gave this time. It can move if more certificates are requested."
  fi
  case "$1" in
    *"too many certificates"*"exact set of"*)
      certificate_limit="Let's Encrypt issues at most 5 certificates in 7 days for the same name, and this machine's name has used them up. To avoid the wait, give the machine another name in the Tailscale admin console and run this again" ;;
    *"too many certificates"*)
      certificate_limit="Let's Encrypt issues at most 50 certificates in 7 days for all new names in a tailnet, and your tailnet has used them up. Another name for the machine does not help, and every new machine in it counts" ;;
    *)
      certificate_limit="Let's Encrypt refuses more requests for now. This shows the reason: sudo journalctl -u tailscaled --since '-1 hour' | grep -i cert" ;;
  esac
}

# Through the address that the owner opens. Tailscale gets its certificate at the first request, which can take long.
check_web_app() {
  local address answer="" tailnet_name
  address=$(read_remote "sudo -n tailscale serve status 2> /dev/null | grep -o '^https*://[^ ]*:$fleet_port' || echo")
  [ -n "$address" ] || die "the setup finished, but Tailscale does not publish the web app. Run this again"
  tailnet_name=${address#*://}
  tailnet_name=${tailnet_name%:*}
  answer=$(read_remote "for try in 1 2 3; do
      curl -fsS -o /dev/null --max-time $WEB_APP_SECONDS '$address/healthz' 2> /dev/null && { echo works; exit; }
      sleep $RECONNECT_PAUSE_SECONDS
    done
    if ! curl -fs -o /dev/null --max-time 10 $WEB_APP_ADDRESS; then echo stopped; exit; fi
    refusal=\$(journalctl -q -u tailscaled --since '-1 hour' 2> /dev/null | grep -F '$tailnet_name' | grep -iE 'rateLimited|too many certificates|got cert' | tail -n 1 | grep -v 'got cert')
    if [ -n \"\$refusal\" ]; then printf 'limited %s\n' \"\$refusal\"; else echo unreachable; fi")
  case "$answer" in
    works) say "The web app answers at $address" ;;
    stopped) die "the setup finished, but the web app does not run. This shows why: sudo fleet status" ;;
    # Nothing is left for another run to do: Tailscale asks again every hour and at each visit.
    "limited "*)
      read_certificate_limit "$answer"
      warn "Fleet runs, but $address does not open yet, because the machine has no HTTPS certificate. $certificate_limit"
      say "Wait $certificate_wait, then open the address.$certificate_note Tailscale gets the certificate automatically, so you do not have to run this again." ;;
    *) die "the setup finished and the web app runs, but $address does not answer. This shows what Tailscale says about its certificate: sudo journalctl -u tailscaled --since '-1 hour' | grep -i cert" ;;
  esac
}

say_what_is_next() {
  local address first_user_shell=""
  if [ "$playbook" = central ]; then
    for address in $(remote "sudo -n tailscale serve status 2> /dev/null | grep -o '^https*://[^ ]*'" < /dev/null); do
      case "$address" in
        *:"$fleet_port") say "Fleet:         $address" ;;
        *:"$panel_port") say "Dokploy panel: $address" ;;
        *:"$pulse_port") say "Pulse:         $address" ;;
      esac
    done
    [ -z "$certificate_wait" ] || say "These addresses do not open $certificate_wait, because the machine has no HTTPS certificate. See above"
    say "If the Dokploy panel has no admin account yet, create it now. Until then, any device your Tailscale policy lets in can."
  fi
  if [ "$login_user" != root ] && [ "$login_user" != "$admin_user" ]; then
    # An account that was turned off as advised below has an expiry date.
    first_user_shell=$(read_remote "if chage -l $login_user 2> /dev/null | grep -q '^Account expires.*: never\$'; then
      shell=\$(getent passwd $login_user | cut -d : -f 7); echo \"\${shell:-/bin/sh}\"; else echo; fi")
  fi
  if [ -n "$first_user_shell" ]; then
    say ""
    say "The user $login_user, which this setup started with, can still log in with its key and use sudo."
    say "Once you have logged in as $admin_user yourself, turn that account off on the machine with:"
    say "  sudo usermod --lock --expiredate 1 --shell /usr/sbin/nologin $login_user"
    say "Its sessions and its own services go on until you end them:"
    say "  sudo loginctl disable-linger $login_user; sudo loginctl terminate-user $login_user"
    say "To turn it on again. A warning about a missing password does no harm:"
    say "  sudo usermod --unlock --expiredate '' --shell $first_user_shell $login_user"
    say "If its own services ran without a login before, also:"
    say "  sudo loginctl enable-linger $login_user"
    say ""
  fi
  if is_marked_locked_down; then
    say_whether_ssh_is_closed
  else
    say "SSH is still open to the internet. Close it with:"
    say "  $0 --lockdown$connection_arguments $name"
  fi
}

# --- Lockdown

undo_minutes=$DEFAULT_UNDO_MINUTES

# Prints armed, idle, or unknown when the machine does not answer
read_undo_state() {
  local status
  status=$(remote_root "! command -v fleet-rollback > /dev/null || fleet-rollback status" < /dev/null) || { echo unknown; return; }
  case "$status" in *'"armed":true'*) echo armed ;; *) echo idle ;; esac
}
readonly LAST_UNDO_FILE=/var/lib/fleet/rollback/last-run.json
read_last_undo() { read_remote "cat $LAST_UNDO_FILE 2> /dev/null || echo"; }
is_marked_locked_down() { remote_root "grep -qs '\"locked_down\": true' $LOCKDOWN_FACT" < /dev/null; }

lockdown_failed() {
  if [ "$(read_undo_state)" != idle ]; then
    die "lockdown failed and is not confirmed. The reason is above. The machine undoes the change by itself. This shows when: sudo fleet-rollback status"
  fi
  local last
  last=$(read_last_undo) || last=unreadable
  explain_undo "$last"
}

# explain_undo <what the machine saved about its last undo>
explain_undo() {
  case "$1" in
    "$last_undo") ;;
    "" | unreadable)
      die "lockdown did not happen. The reason is above. This run could not read whether the undo ran. This says whether SSH is open to the internet: sudo fleet-audit --ssh-now" ;;
    *'"result":"open"'*)
      die "lockdown did not happen. The reason is above. The undo ran, and SSH is open to the internet. This names the rule: sudo fleet-audit --ssh-now" ;;
    *'"ssh":"not known"'*)
      die "lockdown did not happen. The reason is above. The undo ran, but nobody knows whether SSH is open to the internet. This says why: sudo fleet-audit --ssh-now" ;;
    *'"ssh":"not open"'*)
      die "lockdown did not happen. The reason is above. The settings saved before it were damaged, and SSH could not be opened. Use the provider's console: sudo fleet-restore-ssh" ;;
    *'"saved_state":"damaged"'*)
      die "lockdown did not happen. The reason is above. The settings saved before it were damaged, so SSH was opened and nothing else was put back" ;;
  esac
  die "lockdown did not happen. The reason is above. SSH and the firewall are as they were before"
}

# clock_in <minutes>: first as on macOS, then as on Linux
clock_in() { date -v "+$1M" +%H:%M 2> /dev/null || date -d "+$1 minutes" +%H:%M; }

# Only 100.64.0.0/10 is Tailscale's. The rest of 100.0.0.0/8 is public.
is_tailnet_address() { matches "$1" '^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.' || [[ $1 == fd7a:115c:a1e0:* ]]; }

explain_lockdown_wait() {
  say "-- Connection lost. The lockdown continues on the machine. Reconnecting over Tailscale"
  say "   If no login over Tailscale confirms the lockdown, the machine undoes it automatically, $undo_minutes minutes after it closed SSH or after its restart."
  say "   That is usually before $(clock_in $((undo_minutes + RESTART_MINUTES)))."
  is_tailnet_address "$target_host" || say "   From $(clock_in "$undo_minutes") on, this also checks over the public address whether it happened."
}

# Over the public address, which is open when the undo ran or nothing was closed. This login confirms nothing, it only reads.
# Ends the installer when the undo ran. Succeeds when the run failed: its log, which follow_run then reads, has the reason.
public_login_refused=false
find_ended_lockdown() {
  local code=0 found run last
  if is_tailnet_address "$target_host" || [ "$public_login_refused" = true ]; then return 1; fi
  try_login "$admin_user" "$target_host" "$fleet_ssh_port" key || code=$?
  # fail2ban counts refused logins.
  if [ "$code" -eq "$LOGIN_REFUSED" ]; then public_login_refused=true; fi
  [ "$code" -eq "$LOGIN_WORKED" ] || return 1
  # Tailscale works again, for a name that leads there.
  ! is_target_on_tailnet || return 1
  # All of it in one answer, because the connection can break between two.
  found=$(read_remote "run=running
    [ -e $PENDING_FILE ] || run=\$(cat $RESULT_FILE)
    case \$(fleet-rollback status) in *'\"armed\":true'*) undo=armed ;; *'\"armed\":false'*) undo=idle ;; *) undo=unknown ;; esac
    echo \"\$run \$undo last:\$(cat $LAST_UNDO_FILE 2> /dev/null):end\"") || return 1
  # While the run still works, SSH can also be open because nothing is closed yet, and the undo can be that of a failure.
  matches "$found" '^(success|failed) idle last:.*:end$' || return 1
  run=${found%% *}
  last=${found#*last:}
  last=${last%:end}
  [ "$run" != failed ] || return 0
  if [ -z "$last" ] || [ "$last" = "$last_undo" ]; then return 1; fi
  run_started=false
  say ""
  say "No login over Tailscale ($tailnet_address) confirmed the lockdown, so the machine undid it."
  explain_undo "$last"
}

lockdown_unconfirmed() {
  run_started=false
  say ""
  say "This workstation could not log in over Tailscale ($tailnet_address), so nothing was confirmed."
  say "The machine undoes the change automatically within $undo_minutes minutes after it was made or after its restart. If it does not come back from the restart, that is at the latest $LONGEST_UNDO_MINUTES minutes after it was made, or as soon as it starts. Then log in as before:"
  say "  ssh -p $fleet_ssh_port $admin_user@$target_host"
  if is_port_open "$target_host" "$fleet_ssh_port"; then say "SSH answers there now."; fi
  die "lockdown is not confirmed"
}

# prove_tailnet_login <port>: a new login, never the shared connection from before
prove_tailnet_login() { try_login "$admin_user" "$tailnet_address" "$1" key && can_use_sudo; }

confirm_lockdown() {
  local code=0 attempt=1 port open_ports="" undo_state
  step "Logging in again over Tailscale"
  run_started=true
  until prove_tailnet_login "$proof_port"; do
    [ "$attempt" -lt "$PROOF_ATTEMPTS" ] || lockdown_unconfirmed
    attempt=$((attempt + 1))
    sleep "$RECONNECT_PAUSE_SECONDS"
  done
  say "A new login as $admin_user on port $proof_port works, with sudo"

  undo_state=$(read_undo_state)
  if [ "$undo_state" = unknown ]; then lockdown_unconfirmed; fi
  if [ "$undo_state" = armed ]; then
    remote_root "fleet-rollback confirm lockdown" < /dev/null || code=$?
    run_started=false
    if [ "$code" -eq "$NOT_ARMED" ]; then die "too late: the machine has already undone the lockdown. Run the same command again"; fi
    [ "$code" -eq 0 ] || die "could not confirm the lockdown (exit code $code). Run the same command again: it shows whether it was undone"
  elif [ "$(read_last_undo)" = "$last_undo" ] && is_marked_locked_down; then
    run_started=false
    say "Nothing had to change. The machine was locked down already"
  else
    run_started=false
    die "the machine has already undone the lockdown. Run the same command again"
  fi

  if is_target_on_tailnet; then
    say "$target_host is on the tailnet, so whether SSH is closed to the internet was not checked from here"
    return
  fi
  if [ "$(saved_answer fleet_hosting)" = home ] && [ -n "$(saved_answer fleet_home_network)" ]; then
    say "SSH stays open to the home network, as set in $ANSWERS_FILE"
    return
  fi
  if ! matches "$target_host" "$ADDRESS_PATTERN"; then
    say "$target_host is a name, so whether its public address is closed was not checked from here"
    return
  fi
  for port in "$DEFAULT_SSH_PORT" "$fleet_ssh_port"; do
    if is_port_open "$target_host" "$port"; then open_ports="$open_ports $port"; fi
  done
  [ -z "$open_ports" ] || die "the lockdown is confirmed, but these ports still answer on the public address:$open_ports"
  say "Ports $DEFAULT_SSH_PORT and $fleet_ssh_port do not answer on $target_host"
}

lock_down() {
  local machine_state attempt mode saved_minutes
  warn_about_uncommitted_changes
  [ -n "$admin_user" ] || admin_user=$known_admin
  tailnet_address=$(remembered tailnet_address)
  if [ -z "$admin_user" ] || ! matches "$tailnet_address" "$TAILNET_PATTERN"; then
    die "this workstation does not know the Tailscale address of $target_host, and lockdown is never done over the public address. Run install.sh for the machine once without --lockdown"
  fi

  step "Checking the way in over Tailscale"
  if ! try_admin; then
    cat "$work_dir/error" >&2
    die "cannot log in as $admin_user over Tailscale ($tailnet_address). Nothing was changed. Is this workstation on the tailnet, and is Tailscale running on the machine?"
  fi
  can_use_sudo || die "$admin_user cannot use sudo without a password on this machine. Nothing was changed"
  machine_state=$(read_machine_state)
  case "$machine_state" in
    configured | pending-lockdown*) ;;
    new) die "this machine was not set up by install.sh" ;;
    *) die "a setup is still running on this machine. Run install.sh for it without --lockdown to follow it" ;;
  esac
  learn_ports
  if [ "$machine_state" = configured ]; then check_ports "$CHANGE_ANSWER"; fi
  name=$(saved_answer fleet_name)
  remember "$tailnet_address"
  mode=$(saved_answer fleet_sshd_mode)
  proof_port=$fleet_ssh_port
  # Every way to write "off" without quotes that YAML reads as false.
  if matches "$mode" '^([Oo]ff|OFF|[Ff]alse|FALSE|[Nn]o|NO)$'; then proof_port=$DEFAULT_SSH_PORT; fi
  saved_minutes=$(saved_answer fleet_rollback_minutes)
  if matches "$saved_minutes" '^[0-9]+$'; then undo_minutes=$saved_minutes; fi
  for attempt in first second; do
    prove_tailnet_login "$proof_port" || {
      cat "$work_dir/error" >&2
      die "the $attempt test login over Tailscale on port $proof_port failed. Nothing was changed. If fleet_ssh_port in $ANSWERS_FILE is new, run install.sh once without --lockdown first"
    }
    say "The $attempt new login as $admin_user on port $proof_port works, with sudo"
  done

  last_undo=$(read_last_undo)
  if [ "$machine_state" = configured ]; then
    stop_before_downgrade
    copy_bootstrap
    step "Closing public SSH. The machine undoes this by itself if the login afterwards fails"
    remote_root "bash $REMOTE_SCRIPTS/start.sh lockdown false false" < /dev/null
  else
    step "A lockdown is already running here. Reconnecting to it"
    remote_root "bash $REMOTE_SCRIPTS/start.sh resume" < /dev/null
  fi
  follow_run
  confirm_lockdown
  step "Done. Log in with: ssh -p $proof_port $admin_user@$tailnet_address"
}

# --- Main

# Prints new, configured, or pending-<kind of run>
read_machine_state() {
  read_remote "if [ -e $PENDING_FILE ]; then echo pending-\$(cat $PENDING_FILE); elif [ -e $ANSWERS_FILE ]; then echo configured; else echo new; fi"
}
# Empty when the setting or the whole file is not there.
saved_answer() { read_remote "value=; if [ -e $ANSWERS_FILE ]; then value=\$(sed -n 's/^$1: *//p' $ANSWERS_FILE); fi; echo \"\$value\"" | sed 's/ *#.*//' | tr -d "\"' "; }

# Counts also on a machine that has its answers already. An earlier run without the option has saved an empty one, and Fleet
# then lets in only who signed the machine in to the tailnet.
use_owner_login() {
  local saved
  [ -n "$owner_login" ] || return 0
  [ "$playbook" = central ] || die "--owner-login has no use on a machine without Fleet"
  saved=$(saved_answer fleet_owner_login)
  [ "$saved" != "$owner_login" ] || return 0
  [ -z "$saved" ] || die "--owner-login names $owner_login, but the machine has $saved as fleet_owner_login. Nothing was changed. $CHANGE_ANSWER"
  remote_root "
    set -e
    umask 077
    { sed '/^fleet_owner_login:/d' $ANSWERS_FILE; echo; echo 'fleet_owner_login: \"$owner_login\"'; } > $ANSWERS_FILE.new
    mv $ANSWERS_FILE.new $ANSWERS_FILE" < /dev/null
  say "Saved $owner_login as fleet_owner_login in $ANSWERS_FILE on the machine. From this run on, only this login may use Fleet"
}

# Asks before anything is changed. The key goes to the machine with the start of the run, and is removed when that succeeds.
ask_dokploy_key() {
  [ "$pulse" = true ] || return 0
  [ "$playbook" = central ] || die "--pulse has no use on a machine without Fleet"
  [ -z "$dokploy_key" ] || return 0
  [ "$accept_suggestions" = false ] && [ -t 0 ] || die "--pulse needs an API key of the Dokploy panel. Give it with --dokploy-key-file"
  say "Pulse is deployed through Dokploy. Create an API key in its panel, under Settings > Profile. You can delete it there afterwards"
  while true; do
    printf 'API key of Dokploy (not shown while you type): '
    terminal_settings=$(stty -g)
    IFS= read -rs dokploy_key || die "no API key for Dokploy"
    terminal_settings=""
    say ""
    if matches "$dokploy_key" "$DOKPLOY_KEY_PATTERN"; then return; fi
    say "That is not an API key of Dokploy"
  done
}

# Later runs without --pulse keep Pulse as it is.
use_pulse() {
  [ "$pulse" = true ] || return 0
  [ "$(saved_answer fleet_tailnet_services)" != "[pulse]" ] || return 0
  # A list over several lines would lose only its first one.
  if [ -n "$(read_remote "grep -E '^fleet_tailnet_services:[[:space:]]*(#.*)?$' $ANSWERS_FILE 2> /dev/null || true")" ]; then
    die "fleet_tailnet_services in $ANSWERS_FILE on the machine is a list over several lines. Write it as [pulse] and run this again"
  fi
  remote_root "
    set -e
    umask 077
    { sed '/^fleet_tailnet_services:/d' $ANSWERS_FILE; echo; echo 'fleet_tailnet_services: [pulse]'; } > $ANSWERS_FILE.new
    mv $ANSWERS_FILE.new $ANSWERS_FILE" < /dev/null
}

# Fleet cannot change the machine that it runs on, so this asks Fleet, shows the answer, and saves it on the machine. Needs the new scripts there.
use_logs() {
  [ "$logs" = true ] || return 0
  [ "$playbook" = central ] || die "--logs has no use on a machine without Fleet"
  step "Asking Fleet for its log servers"
  local servers confirmed
  servers=$(remote_root "bash $REMOTE_SCRIPTS/logs.sh ask" < /dev/null) || die "Fleet did not name a log server. Install one first, in Settings > Integrations"
  say "The logs of this machine will go to:"
  printf '%s\n' "$servers"
  if [ "$accept_suggestions" = false ]; then
    printf 'Are these your log machines? [y/N]: '
    IFS= read -r confirmed || die "no answer. Use --yes"
    matches "$confirmed" '^[yY]' || die "nothing was changed"
  fi
  remote_root "bash $REMOTE_SCRIPTS/logs.sh save ${servers//$'\n'/ }" < /dev/null || die "the log servers could not be saved on the machine"
}

# warn_about_unused_options <playbook of the setup>: names every option given that a setup started before does not take.
# --fleet-ssh-port has a warning of its own in learn_ports.
warn_about_unused_options() {
  local unused="" unused_answers="" option setting value
  [ "$allow_downgrade" = false ] || unused="$unused --allow-downgrade"
  [ "$build" = false ] || unused="$unused --build"
  [ "$pulse" = false ] || unused="$unused --pulse"
  [ "$logs" = false ] || unused="$unused --logs"
  [ -z "$auth_key" ] || unused="$unused --tailscale-auth-key"
  if [ "$playbook_given" = true ] && [ "$playbook" != "$1" ]; then
    if [ "$playbook" = central ]; then unused="$unused --central"; else unused="$unused --machine-only"; fi
  fi
  if [ -n "$owner_login" ] && [ "$(saved_answer fleet_owner_login)" != "$owner_login" ]; then unused="$unused --owner-login"; fi
  [ -z "$unused" ] || warn "no effect on a setup that was started before:$unused. Run the same command again afterwards"

  while read -r option setting value; do
    if [ -n "$value" ] && [ "$(saved_answer "$setting" < /dev/null)" != "$value" ]; then unused_answers="$unused_answers $option"; fi
  done <<OPTIONS
--name fleet_name $name
--location fleet_location $location
--admin-user fleet_admin_user $admin_user
--domain fleet_base_domain $domain
--timezone fleet_timezone $timezone
--roles fleet_roles ${roles:+[$roles]}
OPTIONS
  if [ "$domain_given" = true ] && [ -z "$domain" ] && [ -n "$(saved_answer fleet_base_domain)" ]; then
    unused_answers="$unused_answers --domain"
  fi
  [ -z "$admin_key_file" ] || unused_answers="$unused_answers --admin-key-file"
  [ -z "$unused_answers" ] ||
    warn "not used, because this setup has its answers already:$unused_answers. When it has ended, change them in $ANSWERS_FILE on the machine, then run the same command again"
}

# The ports of a machine that was set up before, from its own settings
learn_ports() {
  local saved
  saved=$(saved_answer fleet_ssh_port)
  fleet_ssh_port=${saved:-$DEFAULT_FLEET_SSH_PORT}
  saved=$(saved_answer fleet_app_serve_port)
  fleet_port=${saved:-$DEFAULT_FLEET_PORT}
  saved=$(saved_answer fleet_dokploy_panel_serve_port)
  panel_port=${saved:-$DEFAULT_PANEL_PORT}
  saved=$(saved_answer fleet_pulse_serve_port)
  pulse_port=${saved:-$DEFAULT_PULSE_PORT}
  if [ -n "$given_ssh_port" ] && [ "$given_ssh_port" != "$fleet_ssh_port" ]; then
    warn "--fleet-ssh-port is not used, because $ANSWERS_FILE on the machine has the port $fleet_ssh_port. Change it there"
  fi
  # A changed port answers only once the run has come that far, so the one of this connection still counts.
  fleet_ssh_ports=$fleet_ssh_port
  [ "$connection_port" = "$DEFAULT_SSH_PORT" ] || add_fleet_ssh_port "$connection_port"
}

# A machine keeps the kind of its first run, unless this command names the other one.
choose_playbook() {
  local recorded
  recorded=$(read_remote "cat $PLAYBOOK_FILE 2> /dev/null || if grep -q '^fleet_roles:.*mgt' $ANSWERS_FILE; then echo central; else echo machine; fi")
  if [ "$playbook_given" = false ] && [ "$recorded" = machine ]; then
    playbook=machine
    [ "$build" = false ] || die "--build has no use on a machine that was set up with --machine-only"
    say "This machine was set up with --machine-only, so that is used again. Add --central to turn it into the Fleet host"
  elif [ "$playbook" != "$recorded" ]; then
    say "This machine was set up as $recorded. Running $playbook, as asked"
  fi
}

# Finds out how to become root on this machine, and asks for the sudo password if that is needed.
gain_root() {
  local code=0
  can_use_sudo 2> /dev/null && return || code=$?
  [ "$code" -ne "$SSH_LOST" ] || exit "$SSH_LOST"
  if [ "$connection_user" != "$login_user" ]; then
    # A run that was cut off can leave the remembered admin user without sudo. The login given then still works.
    try_login "$login_user" "$target_host" "$initial_port" any ||
      die "$connection_user cannot use sudo without a password, and $login_user cannot log in"
    say "Connected as $connection_user instead"
    code=0
    can_use_sudo 2> /dev/null && return || code=$?
    [ "$code" -ne "$SSH_LOST" ] || exit "$SSH_LOST"
  fi
  [ "$code" -ne "$COMMAND_NOT_FOUND" ] || die "sudo is not installed on this machine. Nothing was changed. Use root instead"
  code=0
  if [ -z "$sudo_password" ]; then
    [ "$accept_suggestions" = false ] && [ -t 0 ] ||
      die "sudo asks $connection_user for a password. Give it with --sudo-password-file, or use root instead"
    printf 'Password of %s for sudo (not shown while you type): ' "$connection_user"
    terminal_settings=$(stty -g)
    IFS= read -rs sudo_password || die "no password for sudo"
    terminal_settings=""
    say ""
    [ -n "$sudo_password" ] || die "no password for sudo"
  fi
  sudo_needs_password=true
  # Sent once only, because the machine may lock the account after a few wrong ones.
  sudo_messages=""
  remote_root true < /dev/null || code=$?
  sudo_messages="2> /dev/null"
  case "$code" in
    0) say "sudo works with the password" ;;
    "$SSH_LOST") exit "$SSH_LOST" ;;
    "$SUDO_REFUSED") die "sudo refused $connection_user: the password is wrong, or this user may not use sudo. What sudo said is above. Nothing was changed" ;;
    *) die "sudo accepts the password of $connection_user, but then does not run a command as root. The reason is above. Nothing was changed. Use root instead" ;;
  esac
}

main() {
  local machine_state saved_admin running_playbook=""
  warn_about_uncommitted_changes

  step "Connecting to $target_host"
  connect
  say "Connected as $connection_user on port $connection_port"
  gain_root

  machine_state=$(read_machine_state)
  case "$machine_state" in
    pending-lockdown*) die "a lockdown is running on this machine. Follow it with --lockdown, or try again in a few minutes" ;;
    pending-*) running_playbook=${machine_state#pending-} machine_state=pending ;;
    configured) choose_playbook ;;
  esac
  if [ "$machine_state" = new ]; then
    # What is remembered belongs to the system from before a reinstall.
    fleet_ssh_ports=$fleet_ssh_port
  else
    learn_ports
  fi
  if [ "$machine_state" = pending ]; then
    step "A setup is already running here. Reconnecting to it"
    warn_about_unused_options "$running_playbook"
    playbook=$running_playbook
  else
    if [ "$machine_state" = new ]; then check_ports "$CHANGE_OPTION"; else check_ports "$CHANGE_ANSWER"; fi
    if [ "$machine_state" = new ] && [ "$pulse" = true ]; then
      die "--pulse is for a Fleet host that is set up. Run this once without --pulse, create the admin of the Dokploy panel, then run it again with --pulse"
    fi
    if [ "$machine_state" = new ] && [ "$logs" = true ]; then
      die "--logs is for a Fleet host that is set up. Run this once without --logs, and install the log servers in Fleet first"
    fi
    stop_before_downgrade
    ask_dokploy_key
    [ "$machine_state" = new ] || use_owner_login
    use_pulse
    copy_bootstrap
    [ "$build" = false ] || copy_app_source
    use_logs
    step "Checking the machine"
    remote_root "bash $REMOTE_SCRIPTS/preflight.sh $playbook" < /dev/null > "$work_dir/suggestions" || die "the machine did not pass the checks above"
    if [ "$machine_state" = new ]; then
      choose_admin_keys
      ask_questions
      prove_key_login
      save_answers
    else
      say "Using the answers saved in $ANSWERS_FILE on the machine"
    fi
  fi

  saved_admin=$(saved_answer fleet_admin_user)
  matches "$saved_admin" "$USER_PATTERN" || die "fleet_admin_user is missing in $ANSWERS_FILE on the machine"
  admin_user=$saved_admin
  name=$(saved_answer fleet_name)
  remember "$(remembered tailnet_address)"

  if [ "$machine_state" = pending ]; then
    # Does nothing when it is running. Starts it again if it was stopped halfway.
    remote_root "bash $REMOTE_SCRIPTS/start.sh resume" < /dev/null
  else
    step "Starting the setup. It takes 5 to 20 minutes and continues if this connection drops"
    printf '%s\n%s\n' "$auth_key" "$dokploy_key" | remote_root "bash $REMOTE_SCRIPTS/start.sh $playbook $build $allow_downgrade $(find_repository)"
  fi
  follow_run
  finish
  [ "$playbook" != central ] || check_web_app
  step "Done"
  say_what_is_next
}

# On one line and in a function, so that a git pull during a long run cannot change what bash still has to read.
if [ "$lockdown" = true ]; then lock_down; else main; fi; exit
