# Fleet: Bootstrap

| | |
|---|---|
| Version | 0.2.2 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 10:01 CST |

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

The roles themselves are being written. This file is filled in as each one lands.

## Role: tailscale

Files: [`bootstrap/roles/tailscale/`](../bootstrap/roles/tailscale/). Pinned version: `fleet_tailscale_version`
in its defaults.

- **The key goes in on standard input** (`--auth-key=file:/dev/stdin`), so it is in no process list, file or
  journal entry. The task has `no_log`, and a second task shows Tailscale's own error with any key removed.
  Removing `no_log` would write the key to the journal, because Ansible logs every command's arguments there.
- **Without a key** the role starts `tailscale up` in the background, prints one line that starts with
  `Open this link to add the machine to your tailnet:`, and waits `fleet_tailscale_sign_in_minutes` (default 15).
- **Already joined means no change.** A different hostname, tag or SSH setting on a joined machine is left as it is.
- **Addresses** are recorded in `/etc/ansible/facts.d/fleet_tailscale.fact` as JSON with `ipv4` and `ipv6`. They
  come from `tailscale ip`, never from looking for a `100.x` address on an interface. Other roles read them as
  `ansible_local.fleet_tailscale.ipv4`, after facts are gathered again.
- **Tailscale may update itself past the pin.** When automatic updates are on for the whole tailnet, each new
  machine turns them on too. The role leaves this alone, and never downgrades a newer version.

## Role: firewall

Files: [`bootstrap/roles/firewall/`](../bootstrap/roles/firewall/). Why each rule exists: `docs/security.md`.
Needs the collection `community.general` (tested with 14.1.0) for its `ufw` module. Ansible Galaxy, where collections
are downloaded from, answered 503 during the build, so an installer that depends on it can fail for that reason alone.

Order inside the role:

1. Skip Proxmox nodes (`/etc/pve` exists).
2. Stop, before changing anything, if another firewall is active: see
   [`find-other-firewalls`](../bootstrap/roles/firewall/files/find-other-firewalls). Rules of UFW, Docker, Tailscale
   and fail2ban are known. Without the `nft` command (Debian 13 does not install it), nftables tables are not checked. Anything else in a built-in chain, or another nftables table, is shown and stops the role.
3. Install UFW and `fleet-rollback`, then compare the machine with the wanted state. If they match, nothing is armed.
4. Check that the connection this run uses would be allowed again. Keep a copy of the first firewall in
   `/var/lib/fleet/firewall-before-fleet/`.
5. Arm the undo, apply, prove a new connection works, confirm.

If step 5 fails, nothing confirms, so the machine undoes the change by itself. An undo that is still armed counts as
"must change", so running the role again finishes the job instead of letting the timer undo it later.

**What "confirm" means**

| Run from | Proof before confirming |
|---|---|
| Another machine | Ansible closes its connection and must open a new one |
| The machine itself (`ansible_connection` is `local`) | A network namespace on the machine opens new SSH connections through the real rules, as a stranger would. They must work before lockdown, and must fail after it. After lockdown Tailscale must also be connected |

The local run confirms by itself on purpose. Leaving the undo armed for the installer would be worse: if the
workstation dropped off, the undo would turn UFW off while later roles start Docker and the Dokploy panel. A
connection to the machine's own address proves nothing, because it uses the loopback interface, which UFW allows.

**For the lockdown role:** set `fleet_locked_down: true` and `fleet_firewall_leave_undo_armed: true` when including
this role. It then skips the connection check and leaves the undo armed. The caller proves access and confirms.

**Rules are recognized by the comment `fleet`.** If the owner already has the same rule without that comment, it stays
theirs: Fleet does not claim it, and never removes it. So an owner's own `allow 22/tcp` **survives lockdown**, and
lockdown must check for that.

## Role: docker

Files: [`bootstrap/roles/docker/`](../bootstrap/roles/docker/). Skips Proxmox nodes. Existing settings in
`/etc/docker/daemon.json` are kept, except the ones Fleet sets.

- **`firewall-backend: iptables` must stay.** `DOCKER-USER` exists only with that backend. Docker also has an
  nftables backend, which ignores the chain, and every published port would be public. iptables is the
  default today. Naming it stops a later release from changing it unnoticed.
- Settings are written before the package is installed, because the package starts Docker by itself.
- Versions are pinned with apt preferences instead of in the install task, for Tailscale too. This also keeps
  `apt upgrade` on them, and a machine with a newer version is left alone instead of failing.

## The undo tool

[`/usr/local/sbin/fleet-rollback`](../bootstrap/roles/firewall/files/fleet-rollback), installed by the firewall role
and shared with lockdown.

| Command | Effect | Exit code |
|---|---|---|
| `arm [minutes]` | Saves the state and starts the timer. Default: `fleet_rollback_minutes`, kept in `/etc/default/fleet-rollback` | 0, or 1 if nothing could be armed. Change nothing then |
| `confirm` | Cancels the undo and deletes the saved state | 0, or **3 if nothing was armed**: the change may be undone already, so treat it as a failure |
| `run [directory]` | Restores now. Without a directory, from the armed state | 0, 3 if there is no saved state, 1 if a step failed |
| `status` | JSON: `armed`, `saved_at`, `seconds_left`, `last_run` | 0 |

- Arming again while armed keeps the first saved state and starts the wait again **with the new time**. Two callers at
  once can therefore lengthen each other's wait, and one's `confirm` cancels it for both. Run one job per machine.
- `last_run` stays after an undo, so Fleet can tell that one happened.
- **After a restart the wait starts again from the beginning.** The timer counts from its own start and does not use
  the clock. A calendar time would depend on the clock being right, and would wait for time sync, which can need
  the network that was just cut off.
- If a step fails, the saved state and timer stay, and the next start of the machine tries again.
- It takes about 15 seconds to finish once it starts.
- It does not restore Tailscale. It brings back the way in that existed before.
- Undoing the first run of the firewall role turns UFW off and empties Fleet's Docker rules.

**Saved state**, in `/var/lib/fleet/rollback/` (root only):

| Path | Content |
|---|---|
| `saved/complete` | Time of saving, UTC. Written last. Without it the state is not valid and nothing is armed |
| `saved/files/<original path>` | Copies of `/etc/ufw`, `/etc/default/ufw`, `/etc/ssh/sshd_config`, `/etc/ssh/sshd_config.d`, and `/etc/systemd/system/ssh.service.d` and `ssh.socket.d`. One that did not exist is missing here, and is removed again on undo |
| `saved/units` | One line each for `ssh.socket`, `ssh.service` and `ufw.service`: name, `is-enabled`, `is-active` |
| `last-run.json` | Result of the last undo |

`confirm` deletes `saved/`. The lockdown role needs a copy that lasts for `fleet-restore-ssh`: copy `saved/` to a
folder of its own right after `arm` and before changing anything, then use `fleet-rollback run <that folder>`. If the
undo was armed already, `saved/` is from before that first change.

## Tested versions of the network roles

On Ubuntu 24.04, Ubuntu 26.04 and Debian 13: Tailscale 1.106.6, Docker 29.10.2, containerd 2.4.3, Buildx 0.39.1,
Compose 5.8.1, all with iptables in its `nf_tables` form. On all three, Docker puts `DOCKER-USER` first in `FORWARD`,
for IPv4 and IPv6, and leaves its content alone when it restarts.

- Ubuntu starts SSH through `ssh.socket`, and Debian 13 through `ssh.service`. The undo tool restores whichever was on.
- Debian 13 comes without UFW and `nft`. The role installs UFW.
