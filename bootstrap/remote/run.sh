#!/usr/bin/env bash
# The body of fleet-bootstrap.service: installs Ansible in its own folder and runs the chosen playbook.
set -euo pipefail
# shellcheck source=bootstrap/remote/common.sh
. "$(dirname "$0")/common.sh"

# Ansible's own use of the cryptography package warns about it on every start.
export PYTHONWARNINGS=ignore::DeprecationWarning,ignore::UserWarning
export ANSIBLE_COLLECTIONS_PATH=$COLLECTIONS_DIR
APT_LOCK_SECONDS=600
CLOUD_INIT_SECONDS=300

record_result() {
  local code=$?
  if [ "$code" -eq 0 ]; then
    printf 'success\n' > "$RESULT_FILE"
    rm -f "$AUTH_KEY_FILE" "$INVENTORY_DIR/host_vars/localhost/auth-key.yml"
  else
    printf 'failed\n' > "$RESULT_FILE" || true # With a full disk, the run must still count as ended.
  fi
  # The options for one run are for this run only. A playbook started by hand uses the same inventory.
  rm -f "$INVENTORY_DIR/host_vars/localhost/build.yml" "$INVENTORY_DIR/host_vars/localhost/downgrade.yml"
  rm -f "$PENDING_FILE"
}
trap record_result EXIT
# Stopped from outside, usually by a shutdown: the run is still pending and continues at the next boot.
trap 'trap - EXIT; exit 143' TERM

# apt refuses everything after a run was cut off in the middle of a package, such as by a power failure.
repair_packages() {
  if [ -z "$(ls /var/lib/dpkg/updates)" ] && [ -z "$(dpkg --audit)" ]; then return; fi
  echo "Repairing packages that were left half installed"
  export DEBIAN_FRONTEND=noninteractive
  # A package can make UFW load its files. See docs/bootstrap.md, "What loads the files".
  local guard
  guard=$(mktemp -d)
  ln -s "$SOURCE_DIR/roles/firewall/files/package-guard" "$guard/ufw"
  # Fails for a package that was cut off while unpacking. apt then unpacks that one again.
  PATH="$guard:$PATH" dpkg --force-confdef --force-confold --configure -a || true
  apt-get -qq -o DPkg::Path="$guard:$PATH" -o DPkg::Lock::Timeout="$APT_LOCK_SECONDS" -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -f install -y
  rm -r "$guard"
}

# UFW loads its files when the machine starts.
refuse_restart_that_opens_ssh() {
  local answer
  grep -qs '"locked_down": *true' /etc/ansible/facts.d/fleet_lockdown.fact || return 0
  answer=$(python3 -I "$SOURCE_DIR/roles/audit/files/fleet-audit" --ssh-after-start) || answer="unknown fleet-audit gave no answer"
  [ "$answer" != closed ] || return 0
  echo "The machine needs a restart, and was not restarted, because nobody knows that SSH stays closed to the internet then: $answer"
  exit 1
}

install_ansible() {
  local wanted
  wanted=$(cat "$SOURCE_DIR/requirements.txt" "$SOURCE_DIR/requirements.yml" | sha256sum)
  if [ "$(cat "$INSTALL_DIR/installed" 2>/dev/null)" = "$wanted" ] && "$VENV_DIR/bin/ansible-playbook" --version > /dev/null 2>&1; then
    return
  fi
  echo "Installing Ansible in $INSTALL_DIR"
  export DEBIAN_FRONTEND=noninteractive
  apt-get -qq -o DPkg::Lock::Timeout="$APT_LOCK_SECONDS" update
  apt-get -qq -o DPkg::Lock::Timeout="$APT_LOCK_SECONDS" install -y git python3-venv > /dev/null
  rm -rf "$VENV_DIR" "$COLLECTIONS_DIR"
  python3 -m venv "$VENV_DIR"
  "$VENV_DIR/bin/pip" install --quiet --disable-pip-version-check --require-hashes --only-binary :all: -r "$SOURCE_DIR/requirements.txt"
  "$VENV_DIR/bin/ansible-galaxy" collection install --no-deps -r "$SOURCE_DIR/requirements.yml" -p "$COLLECTIONS_DIR" > /dev/null
  sync # Otherwise a power failure can leave this mark next to empty files.
  printf '%s\n' "$wanted" > "$INSTALL_DIR/installed"
}

# Only for a warning of Fleet, so a full disk must not stop the run here.
remember_own_start() {
  [ -s "$RESTARTING_FILE" ] || return 0
  if ! cmp -s "$RESTARTING_FILE" "$BOOT_ID_FILE"; then cat "$BOOT_ID_FILE" > "$OWN_START_FILE" || true; fi
  rm -f "$RESTARTING_FILE"
}

run=$(cat "$PENDING_FILE")
remember_own_start
case "$run" in
  "$LOCKDOWN_RESTARTED")
    # The role must not run twice. Only the login from outside is left, which install.sh does.
    echo "=== $(date -u +%FT%TZ) The machine has restarted"
    # install.sh sees it when the undo has run already.
    fleet-rollback extend || true
    exit 0
    ;;
  lockdown)
    # central.yml has settings of its own for the firewall, which lockdown applies too.
    playbook=machine
    if [ "$(cat "$PLAYBOOK_FILE" 2> /dev/null)" = central ]; then playbook=central; fi
    playbook_arguments=("$playbook.yml" --tags lockdown)
    ;;
  *) playbook_arguments=("$run.yml") ;;
esac
echo "=== $(date -u +%FT%TZ) Fleet machine setup: ${playbook_arguments[*]}"

# A new VPS is often still running its first-boot scripts, which also install packages.
if command -v cloud-init > /dev/null; then
  timeout "$CLOUD_INIT_SECONDS" cloud-init status --wait > /dev/null || true
fi

repair_packages
install_ansible

rm -f "$RESTART_FILE"
cd "$SOURCE_DIR"
"$VENV_DIR/bin/ansible-playbook" -i "$INVENTORY_DIR/hosts.yml" "${playbook_arguments[@]}"

if [ -e "$RESTART_FILE" ]; then
  rm -f "$RESTART_FILE"
  refuse_restart_that_opens_ssh
  if [ "$run" = lockdown ]; then printf '%s\n' "$LOCKDOWN_RESTARTED" > "$PENDING_FILE"; fi
  echo "=== $(date -u +%FT%TZ) Restarting the machine. The setup continues by itself afterwards"
  cat "$BOOT_ID_FILE" > "$RESTARTING_FILE" || true
  systemctl reboot
  # Stay active until the shutdown stops this service, so that nobody mistakes the pause for the end.
  # exec also drops the traps, so the run stays pending.
  exec sleep infinity
fi
echo "=== $(date -u +%FT%TZ) Finished"
