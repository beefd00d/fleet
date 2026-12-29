# Fleet: Bootstrap

| | |
|---|---|
| Version | 0.2.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 07:20 CST |

Everything that changes how a machine is set up lives in `bootstrap/`. It uses nothing from the rest of
the repository.

## Layout

| Path | What it is |
|---|---|
| `bootstrap/machine.yml` | Playbook for any machine. Roles in order, one tag per role |
| `bootstrap/central.yml` | Playbook for the central machine. Same roles, plus `dokploy_panel` and `fleet_app` |
| `bootstrap/group_vars/all.yml` | Every shared variable with its default. Roles read these names and no others |
| `bootstrap/roles/<role>/` | One role per setup step |

## Variables

All shared variables start with `fleet_` and are defined once, in
[`bootstrap/group_vars/all.yml`](../bootstrap/group_vars/all.yml). Settings for one machine come from
`/etc/fleet/bootstrap.yml` on the machine, or from inventory variables.

## Lockdown is never part of a normal run

The `lockdown` role carries the `never` tag, so it runs only when asked for by name. Closing public SSH is
safe only when something outside the machine then proves it can still log in over the tailnet, and a plain
playbook run has nobody to do that.

## Installer

[`bootstrap/install.sh`](../bootstrap/install.sh) runs on the workstation and needs only `git` and `ssh`. It must
keep working on macOS's bash 3.2: no associative arrays, no `mapfile`, no `timeout`, and empty arrays only as
`${list[@]+"${list[@]}"}`. The scripts in [`bootstrap/remote/`](../bootstrap/remote) run on the VPS.

What happens, in order:

| Step | Where | Detail |
|---|---|---|
| Connect | Workstation | One shared connection, so a password is typed once |
| Copy | Workstation | `git archive HEAD bootstrap`. Uncommitted and untracked files never reach the VPS, and are listed as a warning |
| Check | `preflight.sh` | System, memory, disk, not already in use. Suggests a name and looks up the location |
| Ask | Workstation | Keys, name, location, user, domain, and roles with `--machine-only`: 6 questions at most. Saved in `/etc/fleet/bootstrap.yml` |
| Prove the key | Workstation | See "Not locking anyone out" |
| Run | `start.sh`, `run.sh` | `fleet-bootstrap.service` installs Ansible in `/opt/fleet-bootstrap` and runs the playbook |
| Follow | `follow.sh` | Prints the log from a byte offset, and reconnects as often as needed |
| Finish | Workstation | New login as the admin user, console password, panel ports closed from outside, login over Tailscale |

### Where things are on the VPS

| Path | What |
|---|---|
| `/etc/fleet/bootstrap.yml` (0600) | The answers. While it exists nothing is asked. Edit it to change a setting |
| `/opt/fleet-bootstrap/` | The copied `source`, the Ansible `venv` and `collections` |
| `/var/lib/fleet/bootstrap/` (0700) | `pending` (a run has not ended), `result`, `restart-requested`, the inventory, the Tailscale auth key |
| `/var/log/fleet/bootstrap.log` (0600) | Output of the current or last run. The one before is `.1` |

The answers are host variables in the inventory, not `-e` variables. Extra variables would beat `set_fact`, so a
role could not change `fleet_locked_down` for the rest of its run.

### Runs that survive a dropped connection and a restart

The run is a systemd unit that is installed and enabled, not one from `systemd-run`: a transient unit is gone
after a restart, and the `base` role often needs one. The unit does nothing unless `pending` exists.

- **Dropped connection:** nothing happens to the run. The installer reconnects, or the same command attaches again.
- **Restart asked for by `base`:** Ansible cannot restart the machine it runs on. The role writes
  `restart-requested` and ends the play, `run.sh` restarts, and the unit runs the whole playbook again at boot.
  This is why every role must be safe to run twice.
- **Restart or stop from outside:** `pending` stays, so the run continues at the next boot.
- **Failure:** `pending` is removed, so the machine does not retry by itself. The same command runs the playbook
  again from the top, where finished steps change nothing.

`NEEDRESTART_SUSPEND` in the unit matters. On Ubuntu, `needrestart` restarts services after an upgrade, and would
restart this one in the middle of it.

### Not locking anyone out

The run turns off root and passwords, which is often the login the installer came in with.

1. The chosen public keys are added to the first login user's `authorized_keys`, and a new login with a key must
   work **and** use one of the chosen keys, before the run starts. Otherwise it stops. This also gives a way back
   after the restart when the first login used a password. The key stays there, harmless, because root is closed.
2. The `sshd` role refuses to continue if the admin user has no key.
3. When reconnecting, root works until `sshd` has run and the admin user works after `user` has, so at most one
   login is refused. The installer never repeats a refused login, because `fail2ban` counts them. Two refused
   root logins and two refused password logins were enough for a ban in testing.
4. The final check is a new login as the admin user. The installer remembers that user and the Tailscale address in
   `~/.local/state/fleet/` on the workstation, so the same `root@<ip>` command works after root is closed. From
   another workstation, add `--admin-user`.
5. A machine that does not answer is tried for 3 minutes, because it may be in the middle of its own restart.

All ports and the Tailscale address are checked against one host key name (`HostKeyAlias`). Without it, ssh asks
about an unknown host again for port 5822.

### "Already used for something else"

`preflight.sh` refuses a machine when a program other than the SSH server accepts TCP connections on an address
that is not loopback, when Docker or Podman containers exist, or when it finds Dokploy, Proxmox, Kubernetes or
Coolify folders. It is checked only while `/etc/fleet/bootstrap.yml` does not exist. There is no override on
purpose: machines in use are for Phase 6.

### Secrets

- `--tailscale-auth-key` takes a **file**, and refuses a key, because arguments are visible in `ps`.
  `<(command)` works. The key goes over ssh's input to a 0600 file and is deleted after a successful run. After a
  failure it stays, so that the next run can continue.
- `--ssh-identity` together with `--admin-key-file` keeps the installer and ssh away from `~/.ssh` completely.

### Ansible and its collections

`requirements.txt` is locked with checksums. ansible-core 2.21 is the newest that runs on Python 3.12 (Ubuntu
24.04). Collections come from GitHub at a commit hash. Ansible Galaxy was the first choice, but it was down (HTTP
503) while this was built, and would have stopped every installation. Install them with `--no-deps`: the one
dependency of `community.general` is only for inventory plugins, and would be fetched from Galaxy.

### Differences from the spec

- Location lookup uses the DB-IP web service from the VPS, because the installer has no database yet. The code is
  suggested only for the 100 common cities in `remote/locations.txt`. Otherwise the city is shown and typed in.
- `remote/names.txt` is the spec's word list without reserved words, city names and the 7 three-letter words that
  its checksum leaves out.
- `--update`, `--lockdown` and `--restore` do not exist yet.

### From a workstation with Ansible

`hosts.example.yml` shows the inventory. Read-only commands in the roles have `check_mode: false`, and steps that
need the user or `fail2ban` ignore errors in check mode only. Without that, `--check --diff` stopped halfway, on
new and finished machines alike. Keep it that way: the preview is step 3 of guide G22.

## Role: base

Hostname, timezone, `/etc/hosts`, full upgrade, standard packages, security updates and time sync.

- `manage_etc_hosts: false` is set next to `preserve_hostname`, because some images rewrite `/etc/hosts` at every boot.
- It restarts when `/run/reboot-required` exists, or when this run's upgrade brought a newer kernel. The kernel is
  compared only after an upgrade. Always comparing could restart a machine with an unusual kernel forever.
- `52fleet-unattended-upgrades` clears the distribution's own list first, because apt adds lists together.
- Time sync is set up only if the system has none, so an image with chrony keeps it.

## Role: user

The admin user, SSH keys, passwordless sudo and a console password.

- Keys are added, never removed, because `dokploy_remote` adds one to the same user.
- The password is made by a shell on the machine and never passes through Ansible. It is set only when the user has
  none. It is kept in `/run/fleet/console-password`, in memory only, until `install.sh` shows and deletes it.
  Nothing is lost if it disappears: `sudo passwd <user>` sets a new one.
- Shell code inside a task must not contain `${#`: Jinja reads `{#` as the start of a comment.

## Role: sshd

- Run from a workstation, the role switches Ansible to the admin user **before** it changes anything. If that login
  fails, the play stops with root still open.
- `Port` lines add up across files, unlike other settings, so the role turns off every other one. A forgotten
  `Port 22` would otherwise survive lockdown.
- `sshd -T` is checked before the restart. If another file wins, `00-fleet.conf` is removed again and the running
  server is not touched. Otherwise the next run would see an unchanged file and never load it.
- Ubuntu makes the ports of `ssh.socket` from `sshd_config` only when systemd reloads, so a restart of
  `ssh.service` alone keeps the old port. The role then waits until exactly the expected ports are listening.
- With `fleet_locked_down` only port 5822 is left. With `fleet_sshd_mode: off` as well, both the service and the
  socket are stopped.
- `AllowStreamLocalForwarding` must stay on, which is sshd's default. Dokploy forwards a socket over SSH to monitor
  remote servers, and that stops working without it. The role does not set it, but fails if another file turns it off.
- `fail2ban` also ignores the tailnet's IPv6 range.
