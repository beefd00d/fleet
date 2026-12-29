#!/usr/bin/env bash
# Sets up a machine from this workstation. Needs only git and ssh here. Runs on macOS's bash 3.2 too.
# How it works and why: docs/bootstrap.md
set -euo pipefail
export LC_ALL=C

usage() {
  cat <<'TEXT'
Usage: ./bootstrap/install.sh [options] root@<ip>

Sets up the central machine (Dokploy panel and Fleet), or any single machine with --machine-only.
Run the same command again to reconnect to a run, to continue after a failure, or to check a finished machine.

  -p <port>                    SSH port of the machine now (default 22)
  --machine-only               Leave out Dokploy's panel and Fleet
  --build                      Build Fleet's images on the VPS instead of downloading a release

Answers. Whatever is given here is not asked:
  --name <word>                Permanent name and hostname, such as atlas
  --location <code>            Location code, such as nyc
  --admin-user <name>          Your user on the machine
  --domain <domain>            Base domain, such as example.dev
  --roles <codes>              With --machine-only: role codes such as app,prx
  --timezone <zone>            Default: this workstation's
  --owner-login <login>        Tailscale login that may use Fleet. Default: whoever signs the machine in
  --admin-key-file <file>      Public SSH keys for your user. Default: found in ~/.ssh and the SSH agent
  --yes                        Accept every suggestion and ask nothing

Running without anyone present:
  --tailscale-auth-key <file>  File that holds a Tailscale auth key. A file, because arguments are visible in ps
  --ssh-identity <file>        Private key to connect with. Then ~/.ssh and the SSH agent are not used,
                               as long as --admin-key-file is given too
  --ssh-option <option>        Passed to ssh as -o <option>. Can be repeated
TEXT
}

readonly DEFAULT_SSH_PORT=22
readonly FLEET_SSH_PORT=5822
readonly SSH_LOST=255
readonly RUN_FAILED=3
readonly RECONNECT_SECONDS=900
readonly RECONNECT_PAUSE_SECONDS=5
readonly FIRST_ANSWER_SECONDS=180
readonly PORT_CHECK_SECONDS=5
# Traefik, Dokploy's panel, and Fleet and the panel as served on the tailnet. None may answer from the internet on the central machine.
readonly PRIVATE_PORTS="80 443 3000 8443 8444 8700"
readonly REMOTE_DIR=/opt/fleet-bootstrap
readonly REMOTE_SCRIPTS=$REMOTE_DIR/source/remote
readonly ANSWERS_FILE=/etc/fleet/bootstrap.yml
readonly PENDING_FILE=/var/lib/fleet/bootstrap/pending
readonly CONSOLE_PASSWORD_FILE=/run/fleet/console-password

# Stricter than the roles, because a hostname cannot end with a hyphen.
readonly NAME_PATTERN='^[a-z][a-z0-9-]{0,61}[a-z0-9]$'
readonly LOCATION_PATTERN='^[a-z0-9]{3}$'
readonly USER_PATTERN='^[a-z_][a-z0-9_-]{0,31}$'
readonly DOMAIN_PATTERN='^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$'
readonly ROLES_PATTERN='^[a-z]{3}(,[a-z]{3})*$'
readonly TIMEZONE_PATTERN='^[A-Za-z0-9_+/-]+$'
readonly LOGIN_PATTERN='^[A-Za-z0-9._%+@-]+$'
readonly AUTH_KEY_PATTERN='^tskey-[A-Za-z0-9-]+$'
readonly PUBLIC_KEY_PATTERN='^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/=]+( .*)?$'

say() { printf '%s\n' "$*"; }
current_step="" is_failure_explained=false
step() { current_step=$*; printf '\n== %s\n' "$*"; }
warn() { printf 'Warning: %s\n' "$*" >&2; }
die() { is_failure_explained=true; printf 'Error: %s\n' "$*" >&2; exit 1; }
matches() { [[ $1 =~ $2 ]]; }

# --- Options

initial_port=$DEFAULT_SSH_PORT
playbook=central
build=false
accept_suggestions=false
name="" location="" admin_user="" domain="" roles="" timezone="" owner_login=""
admin_key_file="" auth_key_file="" ssh_identity="" target=""
domain_given=false roles_given=false
ssh_options=()

while [ $# -gt 0 ]; do
  case "$1" in
    -p | --name | --location | --admin-user | --domain | --roles | --timezone | --owner-login | --admin-key-file | \
      --tailscale-auth-key | --ssh-identity | --ssh-option)
      [ $# -ge 2 ] || die "$1 needs a value"
      ;;
  esac
  case "$1" in
    -h | --help) usage; exit 0 ;;
    -p) initial_port=$2; shift ;;
    --machine-only) playbook=machine ;;
    --build) build=true ;;
    --yes) accept_suggestions=true ;;
    --name) name=$2; shift ;;
    --location) location=$2; shift ;;
    --admin-user) admin_user=$2; shift ;;
    --domain) domain=$2 domain_given=true; shift ;;
    --roles) roles=$2 roles_given=true; shift ;;
    --timezone) timezone=$2; shift ;;
    --owner-login) owner_login=$2; shift ;;
    --admin-key-file) admin_key_file=$2; shift ;;
    --tailscale-auth-key) auth_key_file=$2; shift ;;
    --ssh-identity) ssh_identity=$2; shift ;;
    --ssh-option) ssh_options+=(-o "$2"); shift ;;
    -*) usage >&2; die "unknown option $1" ;;
    *) [ -z "$target" ] || die "only one machine at a time"; target=$1 ;;
  esac
  shift
done

[ -n "$target" ] || { usage >&2; exit 1; }
matches "$target" '^[A-Za-z0-9_.-]+@[A-Za-z0-9_.:-]+$' || die "give the machine as root@<ip>"
login_user=${target%%@*}
target_host=${target#*@}
matches "$initial_port" '^[1-9][0-9]{0,4}$' && [ "$initial_port" -le 65535 ] || die "-p needs a port number"
if [ "$playbook" = machine ]; then
  [ "$build" = false ] || die "--build has no use with --machine-only"
elif [ "$roles_given" = true ]; then
  die "--roles is only for --machine-only. The central machine always has the role mgt"
fi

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
[ -z "$admin_key_file" ] || [ -r "$admin_key_file" ] || die "cannot read $admin_key_file"
[ -z "$ssh_identity" ] || [ -r "$ssh_identity" ] || die "cannot read $ssh_identity"

auth_key=""
if [ -n "$auth_key_file" ]; then
  case "$auth_key_file" in tskey-*) die "--tailscale-auth-key needs a file that holds the key, not the key itself, which other users could see in ps" ;; esac
  # Not tested with -r first, so that <(command) works too.
  auth_key=$(tr -d '[:space:]' < "$auth_key_file") || die "cannot read $auth_key_file"
  matches "$auth_key" "$AUTH_KEY_PATTERN" || die "$auth_key_file does not hold a Tailscale auth key"
fi

for tool in git ssh ssh-keygen; do
  command -v "$tool" > /dev/null || die "$tool is needed on this workstation"
done
repository=$(cd "$(dirname "$0")/.." && pwd)
git -C "$repository" rev-parse --verify --quiet HEAD > /dev/null || die "run this from a git clone of Fleet"

# --- SSH

work_dir=$(mktemp -d /tmp/fleet.XXXXXX) # Short, because macOS limits the length of a control socket's path.
control_socket=$work_dir/ssh
# Remembers, per machine, which user to come back as. The first run turns off the login it started with.
state_dir=${XDG_STATE_HOME:-$HOME/.local/state}/fleet
known_hosts_file=$HOME/.ssh/known_hosts
connection_user="" connection_host="" connection_port="" sudo=""
run_started=false

close_connection() {
  if [ -S "$control_socket" ]; then
    ssh -F /dev/null -o ControlPath="$control_socket" -O exit fleet 2> /dev/null || true
  fi
  rm -f "$control_socket"
}
# shellcheck disable=SC2329 # called by the trap
leave() {
  local code=$?
  close_connection
  rm -rf "$work_dir"
  # A command that failed ends the script through set -e, with at most its own message.
  if [ "$code" -ne 0 ] && [ "$code" -lt 128 ] && [ "$is_failure_explained" = false ]; then
    printf 'Error: "%s" failed with exit code %s. Fix it, then run the same command again\n' "$current_step" "$code" >&2
  elif [ "$code" -eq "$SSH_LOST" ]; then
    printf 'Error: the connection to the machine was lost. Run the same command again\n' >&2
  fi
  if [ "$run_started" = true ]; then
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

# The same host key is expected on port 22, on 5822 and on the Tailscale address, so all are checked
# under one name. Without this, ssh would ask about an "unknown" host again for each of them.
resolved_name=$(ssh "${ssh_options[@]}" -G "$login_user@$target_host" 2> /dev/null |
  awk '$1 == "hostname" {host = $2} $1 == "hostkeyalias" {alias = $2} END {print (alias != "" && alias != "none") ? alias : host}')
host_key_name=${resolved_name:-$target_host}
ssh_options+=(-o HostKeyAlias="$host_key_name")
memory_file=$state_dir/$(printf '%s' "$host_key_name" | tr -c 'A-Za-z0-9.-' '_')

remembered() { sed -n "s/^$1=//p" "$memory_file" 2> /dev/null || true; }
remember() {
  printf 'admin_user=%s\ntailnet_address=%s\n' "$admin_user" "$1" > "$memory_file"
}

readonly LOGIN_WORKED=0 LOGIN_REFUSED=1 LOGIN_UNREACHABLE=2
# try_login <user> <host> <port> any|key: opens the shared connection. "key" never asks for a password.
try_login() {
  local code=0 method=()
  attempted_port=$3
  if [ "$4" = key ]; then method=(-o PreferredAuthentications=publickey); fi
  close_connection
  # Output goes to files because the shared connection stays open and would keep a pipe from closing.
  ssh "${ssh_options[@]}" ${method[@]+"${method[@]}"} -o ControlMaster=yes -o ControlPersist=yes -o ControlPath="$control_socket" \
    -p "$3" "$1@$2" true < /dev/null > "$work_dir/output" 2> "$work_dir/error" || code=$?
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
    die "the machine's SSH host key is not the expected one. If you reinstalled it, run: ssh-keygen -R '$host_key_name' -f '$known_hosts_file'"
  fi
  if grep -qiE 'permission denied|too many authentication failures' "$work_dir/error"; then return "$LOGIN_REFUSED"; fi
  return "$LOGIN_UNREACHABLE"
}

# try_admin: the ways in as the admin user. Stops at the first refusal, because fail2ban counts those.
try_admin() {
  local code port tailnet_address
  [ -n "$admin_user" ] || return "$LOGIN_UNREACHABLE"
  tailnet_address=$(remembered tailnet_address)
  for port in "$FLEET_SSH_PORT" "$DEFAULT_SSH_PORT"; do
    code=0
    try_login "$admin_user" "$target_host" "$port" key || code=$?
    [ "$code" -eq "$LOGIN_UNREACHABLE" ] || return "$code"
  done
  matches "$tailnet_address" '^100\.[0-9.]+$' || return "$LOGIN_UNREACHABLE"
  try_login "$admin_user" "$tailnet_address" "$FLEET_SSH_PORT" key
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
      if [ "$attempted_port" = "$FLEET_SSH_PORT" ] && [ "$initial_port" != "$FLEET_SSH_PORT" ]; then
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
  if [ -z "$known_admin" ] && [ "$initial_port" != "$FLEET_SSH_PORT" ]; then
    local likely_admin=${admin_user:-$(id -un)}
    if matches "$likely_admin" "$USER_PATTERN" && [ "$likely_admin" != root ]; then
      try_login "$likely_admin" "$target_host" "$FLEET_SSH_PORT" key || code=$?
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
  local code waited=0
  while true; do
    code=0
    connect_once || code=$?
    case "$code" in
      "$LOGIN_WORKED") return ;;
      "$LOGIN_REFUSED")
        cat "$work_dir/error" >&2
        die "$refused_user@$target_host refused the login. If the machine was set up before, give your user on it with --admin-user"
        ;;
    esac
    # Only silence is tried again, never a refused login.
    if [ "$waited" -ge "$FIRST_ANSWER_SECONDS" ]; then
      cat "$work_dir/error" >&2
      die "$target_host does not answer on port $initial_port. After refused logins, its fail2ban may have banned this workstation for 30 minutes"
    fi
    [ "$waited" -gt 0 ] || say "No answer yet. The machine may be starting or restarting. Trying for $((FIRST_ANSWER_SECONDS / 60)) minutes"
    sleep "$RECONNECT_PAUSE_SECONDS"
    waited=$((waited + RECONNECT_PAUSE_SECONDS))
  done
}

# After a restart or a dropped connection. Which login works depends on how far the run is: root until the
# sshd role, the admin user from the user role on. So at most one of the two is refused.
reconnect() {
  local waited=0 root_code admin_code
  while [ "$waited" -lt "$RECONNECT_SECONDS" ]; do
    admin_code=0 root_code=0
    if [ "$connection_user" = "$admin_user" ]; then
      try_admin && return || admin_code=$?
      # With -p, only the port it started with answers until the sshd role has run.
      if [ "$admin_code" -eq "$LOGIN_UNREACHABLE" ] && [ "$login_user" = "$admin_user" ]; then
        try_login "$login_user" "$target_host" "$initial_port" key && return || admin_code=$?
      fi
    else
      try_login "$login_user" "$target_host" "$initial_port" key && return || root_code=$?
      if [ "$root_code" -eq "$LOGIN_REFUSED" ]; then
        try_admin && return || admin_code=$?
      else
        # With -p, the port it started with is closed once the sshd role has run. Fleet's port then answers.
        try_login "$admin_user" "$target_host" "$FLEET_SSH_PORT" key && return || admin_code=$?
      fi
    fi
    if [ "$admin_code" -eq "$LOGIN_REFUSED" ]; then
      cat "$work_dir/error" >&2
      die "the machine refuses the login. Run the same command again in a moment"
    fi
    sleep "$RECONNECT_PAUSE_SECONDS"
    waited=$((waited + RECONNECT_PAUSE_SECONDS))
  done
  die "the machine did not come back within $((RECONNECT_SECONDS / 60)) minutes. Look at its console"
}

quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
remote() { # remote <command line>: as the login user. Input is passed on
  ssh "${ssh_options[@]}" -o ControlPath="$control_socket" -p "$connection_port" "$connection_user@$connection_host" "$1"
}
remote_root() { remote "$sudo bash -c $(quote "$1")"; }
can_use_sudo() { [ -z "$sudo" ] || remote "$sudo true" < /dev/null; }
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
  local used
  # shellcheck disable=SC2016 # expanded by the remote shell
  printf '%s\n' "$admin_keys" | remote 'umask 077
    mkdir -p ~/.ssh
    file=~/.ssh/authorized_keys
    touch "$file"
    [ -z "$(tail -c 1 "$file")" ] || echo >> "$file"
    while read -r type key comment; do
      grep -qF "$key" "$file" || printf "%s %s %s\n" "$type" "$key" "$comment" >> "$file"
    done'
  if ! ssh -v "${ssh_options[@]}" -o ControlPath=none -o PreferredAuthentications=publickey \
    -p "$connection_port" "$connection_user@$connection_host" true < /dev/null > /dev/null 2> "$work_dir/error"; then
    die "none of the chosen SSH keys can log in from this workstation. Nothing was changed except $connection_user's authorized_keys"
  fi
  used=$(sed -n 's/.*Server accepts key:.*\(SHA256:[A-Za-z0-9+/=]*\).*/\1/p' "$work_dir/error" | tail -n 1)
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
    say "-- Connection lost. The setup continues on the machine. Reconnecting"
    reconnect
    say "-- Connected as $connection_user"
  done
  run_started=false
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

finish() {
  local tailnet_address port open_ports="" password
  step "Checking from this workstation"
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
      say "Password for $admin_user, only for the provider's console. Shown once, saving it is optional: $password"
      say ""
    fi
  elif remote_root "test -e $CONSOLE_PASSWORD_FILE" < /dev/null; then
    say "The console password of $admin_user is not shown here, because this output is not a terminal."
    say "Until the next restart it can be read on the machine: sudo cat $CONSOLE_PASSWORD_FILE"
  fi

  if [ "$playbook" = central ]; then
    for port in $PRIVATE_PORTS; do
      if is_port_open "$target_host" "$port"; then open_ports="$open_ports $port"; fi
    done
    [ -z "$open_ports" ] || die "these ports answer on the public address and must not:$open_ports"
    say "Ports $PRIVATE_PORTS do not answer on $target_host"
  fi

  if [ -n "$tailnet_address" ]; then
    if try_login "$admin_user" "$tailnet_address" "$FLEET_SSH_PORT" key; then
      say "Login over Tailscale works: $admin_user@$tailnet_address, port $FLEET_SSH_PORT"
    else
      say "This workstation could not log in over Tailscale ($tailnet_address). Is it on the same tailnet?"
    fi
  fi
}

# --- Main

main() {
  local machine_state saved_admin
  warn_about_uncommitted_changes

  step "Connecting to $target_host"
  connect
  say "Connected as $connection_user on port $connection_port"
  if ! can_use_sudo; then
    # A run that was cut off can leave the remembered admin user without sudo. The login given then still works.
    if [ "$connection_user" = "$login_user" ] || ! try_login "$login_user" "$target_host" "$initial_port" any || ! can_use_sudo; then
      die "$connection_user needs sudo without a password. Use root instead"
    fi
    say "Connected as $connection_user instead"
  fi

  machine_state=$(read_remote "if [ -e $PENDING_FILE ]; then echo pending; elif [ -e $ANSWERS_FILE ]; then echo configured; else echo new; fi")
  if [ "$machine_state" = pending ]; then
    step "A setup is already running here. Reconnecting to it"
  else
    copy_bootstrap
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

  saved_admin=$(read_remote "sed -n 's/^fleet_admin_user: *//p' $ANSWERS_FILE" | tr -d "\"' ")
  matches "$saved_admin" "$USER_PATTERN" || die "fleet_admin_user is missing in $ANSWERS_FILE on the machine"
  admin_user=$saved_admin
  remember "$(remembered tailnet_address)"

  if [ "$machine_state" = pending ]; then
    # Does nothing when it is running. Starts it again if it was stopped halfway.
    remote_root "bash $REMOTE_SCRIPTS/start.sh resume" < /dev/null
  else
    step "Starting the setup. It takes 5 to 20 minutes and continues if this connection drops"
    printf '%s' "$auth_key" | remote_root "bash $REMOTE_SCRIPTS/start.sh $playbook $build"
  fi
  follow_run
  finish
  step "Done"
}

# On one line and in a function, so that a git pull during a long run cannot change what bash still has to read.
main; exit
