# shellcheck shell=bash
# Paths shared by the scripts that run on the VPS. Sourced, never run.
# shellcheck disable=SC2034
INSTALL_DIR=/opt/fleet-bootstrap
SOURCE_DIR=$INSTALL_DIR/source
VENV_DIR=$INSTALL_DIR/venv
COLLECTIONS_DIR=$INSTALL_DIR/collections
ANSWERS_FILE=/etc/fleet/bootstrap.yml
STATE_DIR=/var/lib/fleet/bootstrap
INVENTORY_DIR=$STATE_DIR/inventory
# The secrets that a run was given. Removed when it succeeds.
AUTH_KEY_FILE=$STATE_DIR/auth-key.yml
# Holds "central", "machine" or "lockdown" from the start of a run until it ends, across restarts.
PENDING_FILE=$STATE_DIR/pending
# What it holds after the restart that belongs to a lockdown.
LOCKDOWN_RESTARTED=lockdown-restarted
# Written by the base and lockdown roles when the machine must restart before the run can go on.
RESTART_FILE=$STATE_DIR/restart-requested
# The start that this setup is about to end, from the order to restart until the next start.
RESTARTING_FILE=$STATE_DIR/restarting-from
# The last start that came from such a restart. fleet-audit reads it, or Fleet would warn about a restart that nobody explains.
OWN_START_FILE=$STATE_DIR/own-start
BOOT_ID_FILE=/proc/sys/kernel/random/boot_id
# "central" or "machine": what this machine was set up as, for later runs that do not say.
PLAYBOOK_FILE=$STATE_DIR/playbook
# "success" or "failed", for the last run that ended.
RESULT_FILE=$STATE_DIR/result
LOG_DIR=/var/log/fleet
LOG_FILE=$LOG_DIR/bootstrap.log
UNIT=fleet-bootstrap.service
