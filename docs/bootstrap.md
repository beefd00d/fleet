# Fleet: Bootstrap

| | |
|---|---|
| Version | 0.104.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2027-01-02 09:52 CST |

Everything that changes how a machine is set up lives in `bootstrap/`. It uses nothing from the rest of
the repository.

## Layout

| Path | What it is |
|---|---|
| `bootstrap/machine.yml` | Playbook for any machine. Roles in order, one tag per role |
| `bootstrap/central.yml` | Playbook for the Fleet host. The same without `dokploy_remote`, plus `dokploy_panel` and `fleet_app` |
| `bootstrap/group_vars/all.yml` | Every shared setting with its default. See "Variables" |
| `bootstrap/bootstrap.example.yml` | The same settings, explained for the owner |
| `bootstrap/roles/<role>/` | One role per setup step. Values that a role works out from the shared settings are in its `vars/main.yml` |
| `bootstrap/install.sh`, `bootstrap/remote/` | The installer: the part on the workstation, and the scripts on the VPS |

The role sections below are in the order in which the roles run.

## Order of the roles

| # | Role | `machine.yml` | `central.yml` | Why here |
|---|---|---|---|---|
| 1 | `base` | Yes | Yes | It upgrades the system and may end the play for a restart, so nothing else has begun by then |
| 1b | `automatic_updates` | Yes | Yes | It was a part of `base`, so the tag `base` runs it too |
| 2 | `user` | Yes | Yes | The admin user must exist before `sshd` turns root off |
| 3 | `sshd` | Yes | Yes | Before `firewall`, which allows only 22 and `fleet_ssh_port`. A machine that starts with SSH on another port must listen on those first |
| 4 | `tailscale` | Yes | Yes | Before `firewall`, whose check on a locked machine needs a connected Tailscale |
| 5 | `firewall` | Yes | Yes | Before anything that starts Docker, so that no container port is public even for a moment |
| 5b | `firewall_rules`, `remove_access` | Only by name | Only by name | One change that Fleet asks for in a single run: rules of the owner, and one user, key, container or SSH server to take away |
| 6 | `docker` | Yes | Yes | |
| 7 | `dokploy_panel` | | Yes | Refuses to run without the firewall: whoever opens a new panel first becomes its admin |
| 8 | `fleet_app` | | Yes | |
| 8b | `tailnet_services` | | Yes | Tells Fleet where Dokploy is. Pulse, only when `fleet_tailnet_services` has it. After `fleet_app`, because it needs Dokploy and the network of Fleet's worker |
| 8c | `log_server` | Yes | Yes | Before `logs`, because a log machine sends to itself too. Says so and does nothing on a machine that is no log server. See "Role: log_server" |
| 9 | `pulse_agent`, `logs` | Yes | Yes | After `tailnet_services`, which leaves the address and the token for the agent of the Fleet host. See "Role: logs" |
| 10 | `dokploy_remote` | Yes | | Needs Docker |
| 11 | `audit` | Yes | Yes | |
| 11b | `benchmark` | Only by name | | Installs what a benchmark of Fleet uses. The setup of a machine does not need it |
| 12 | `lockdown` | Only by name | Only by name | See "Lockdown is never part of a normal run" |

**On the first run, every port that `sshd` opens is public until `firewall` has run.** UFW is not on yet, and
`tailscale` in between can wait 15 minutes for the owner to open the sign-in link. For 22 and `fleet_ssh_port` that is
intended. A port that must never be public may be opened only after `firewall` has run. Nothing in the roles does that
yet: it needs a step of its own after `firewall`. On later runs UFW is already on.

## Variables

Settings that the installer, Fleet or more than one role use start with `fleet_` and have their default in
[`bootstrap/group_vars/all.yml`](../bootstrap/group_vars/all.yml), so a role can read them without `default()`.

- **What belongs to one role stays in that role**, also when its name starts with `fleet_`: `fleet_tailscale_version` and
  `fleet_tailscale_sign_in_minutes`, `fleet_docker_versions`, `fleet_firewall_leave_undo_armed`, which only the lockdown role sets,
  `fleet_firewall_allows_worker_ssh`, which only `central.yml` sets, and `fleet_sshd_keeps_first_user`, which only Fleet sets.
- **Settings for one machine** come from `/etc/fleet/bootstrap.yml` on the machine, or from inventory variables. They
  win over `group_vars/all.yml` and over a role's `defaults/`, but not over a role's `vars/`.
- **In an inventory, set them on the host,** as `hosts.example.yml` does. In a group they lose to `group_vars/all.yml`
  without a word.
- **Nothing checks the settings as a whole.** A misspelled name is ignored. Several roles check what they need with
  `ansible.builtin.assert` before they change anything, as the first task of `user` does.
- **The ports are checked together** in [`check-ports.yml`](../bootstrap/roles/base/tasks/check-ports.yml) of `base`, before
  anything is changed: `fleet_ssh_port`, `fleet_app_serve_port`, `fleet_dokploy_panel_serve_port` and `fleet_pulse_serve_port` must be port numbers, all
  different, and none that another service uses. `sshd`, `firewall`, `lockdown`, `dokploy_panel`, `fleet_app` and `tailnet_services` do the same check
  first, because each can run alone. `check_ports` in `install.sh` repeats it with a copy of the list, before it copies anything. The
  same ports are refused on every machine, also on one without Fleet and the panel.
- **`fleet_is_locked_down` is what roles read,** never `fleet_locked_down`. See "How the machine remembers it".

### Adding a shared setting

1. Add it with its default and a short comment to `group_vars/all.yml` (`""` or `[]` for one that is off by default),
   and with an explanation to `bootstrap.example.yml`.
2. Use it in the roles. Put a value that is worked out from it in the role's `vars/main.yml`, as `sshd_ports` is.
3. Check it with an `assert` in the first role that uses it. Every role can run alone, so a role that would do harm with a
   wrong value needs the check itself.
4. **Roles need nothing more.** `start.sh` links `/etc/fleet/bootstrap.yml` into the inventory as host variables, so every
   setting in that file reaches them. A machine that is set up already gets the default until the owner edits the file.
5. **Only if `install.sh` needs it too:** see "How the installer knows a setting".
6. If it changes a port, go through "The SSH ports" and "Looking from outside". If it changes what `lockdown` leaves behind,
   change `lockdown_is_done` in `apply.yml` too, or a second lockdown never counts as done.
7. Run the static checks and the second run in `docs/testing.md`, and describe it here.

## The SSH ports

sshd listens on every address, IPv4 and IPv6, and **UFW alone decides who reaches it**. The roles never write a
`ListenAddress`: with the Tailscale address there, sshd would fail to start whenever Tailscale is not up yet.

| What | Where | Port |
|---|---|---|
| `Port` lines | `sshd_ports` in [`sshd/vars/main.yml`](../bootstrap/roles/sshd/vars/main.yml), written by `templates/00-fleet.conf.j2` | 22 and `fleet_ssh_port`. After lockdown only `fleet_ssh_port` |
| Check of `sshd -T` and of the listening ports | `configure.yml` and `listening.yml` of the `sshd` role | Exactly `sshd_ports`, nothing more |
| `fail2ban` | `sshd/templates/fail2ban.local.j2` | 22 and `fleet_ssh_port`, also after lockdown |
| UFW, from the internet | `firewall_rules_public_ssh` in [`firewall/vars/main.yml`](../bootstrap/roles/firewall/vars/main.yml) | 22 and `fleet_ssh_port`. After lockdown none |
| UFW, from the home network | `firewall_rules_home_ssh` there, with `fleet_hosting: home` and `fleet_home_network` | 22 and `fleet_ssh_port`, also after lockdown. Nothing listens on 22 then. A run without `fleet_home_network` removes the rules of an earlier one. Fleet passes what it has detected; without Fleet it is set by hand in `/etc/fleet/bootstrap.yml` |
| UFW, from the tailnet | `firewall_rules_tailnet` there | Every port. See below |
| Guard during a reload | `firewall/templates/before.init.j2` | Lets in 22 and `fleet_ssh_port` before lockdown, none after it |
| Check of the connection of the run | `firewall/tasks/check-connection.yml` | 22 and `fleet_ssh_port`, or any port over the tailnet |
| Proof on the machine | `firewall/files/probe-ssh-locally <open or closed> <port>...`, called by `confirm-local.yml` and by lockdown's `apply.yml` | 22 and `fleet_ssh_port`. One call has one expectation for all its ports |
| Is lockdown done already | `lockdown_is_done` in lockdown's `apply.yml` | `sshd -T` must show `fleet_ssh_port` and no other, and the server must start at boot, or with `fleet_sshd_mode: off` neither start nor run |
| Rules of the owner that stop lockdown | `lockdown_foreign_ssh_rules` in `lockdown/vars/main.yml` | Any that lets the internet reach 22 or `fleet_ssh_port` |
| Containers to other machines | The chain `fleet-tailnet` in `firewall/templates/docker-rules.j2` | 22, 5514 and 9427 through `tailscale0` are blocked. 22 and 9427 are not for the worker of Fleet on the Fleet host. On a log machine its own containers are refused by UFW and by the units of the role `log_server` |
| **The installer** | `fleet_ssh_port` and `fleet_ssh_ports` in `install.sh` | `fleet_ssh_port`. See "Another SSH port" |
| `fleet-audit` | | Reports whatever ports it finds. It knows no expected ones |

**The tailnet rule** is `ufw allow in on tailscale0 comment 'fleet'`. It names no port, protocol or address, so
everything that arrives on `tailscale0` is allowed, over IPv4 and IPv6, before and after lockdown. A port that is meant
only for the tailnet needs no UFW rule. It must stay out of `firewall_rules_public_ssh`, of the guard and of the "open"
proof in `confirm-local.yml`, and belongs in `lockdown_is_done`, `lockdown_foreign_ssh_rules` and the "closed" proof. In
`sshd_ports` alone it would be public during the first run: see "Order of the roles". `fail2ban` never bans tailnet
addresses, so it does nothing for such a port.

**`fleet_sshd_mode: off`** has an effect only after lockdown. It stops the whole SSH server, so none of its ports is left.
Port 22 of the tailnet address then still answers, because that is Tailscale SSH, which is part of `tailscaled`.

### Another SSH port

- **On a new machine:** `install.sh --fleet-ssh-port <port>`, which writes the setting into the answers. **On one that is set
  up:** change `fleet_ssh_port` in `/etc/fleet/bootstrap.yml`, then run `install.sh` once. The option does not change it there, and
  the installer says so.
- **While a run changes the port, both can be the right one.** The new one answers only after `sshd`, and from the internet
  only after `firewall`. So `fleet_ssh_ports` holds the new port and the one of the present connection. A reconnect as the admin
  user tries both, then 22. As the first login user it tries that login first, then the admin user on both. After a run that
  succeeded, only the new one is left.
- **Not with `--lockdown`.** Its first proof logs in on the port in the settings, so it refuses and changes nothing until an
  ordinary run has changed the port. With `fleet_sshd_mode: off` the proof is on 22 and does not notice.
- **The `sshd` role stops when another program has the port.** A locked machine listens on that port only, so its SSH server would
  not start again.
- **Another workstation** does not know the port. Give it with `--fleet-ssh-port`. Without it the installer tries 5822, then
  root on `-p`, which counts as 3 failures for `fail2ban` when root is closed. A second try like that bans the workstation.

## Looking from outside

Only a connection from another machine shows whether a port is closed. A provider's firewall and the machine's own rules
look the same from inside.

| Check | When | Looks at |
|---|---|---|
| `finish` in `install.sh` | At the end of every run on the Fleet host | 80, 443, 3000, 7655, 8700 and the three Serve ports from the settings. An open one ends the run with an error |
| `confirm_lockdown` in `install.sh` | After `--lockdown` was confirmed | 22 and `fleet_ssh_port`. An open one is an error, but the lockdown stays confirmed |
| `probe-ssh-locally` | On the machine: after a change by the `firewall` role in a local run, and in every lockdown | 22 and `fleet_ssh_port` from a network namespace that stands in for a stranger. Skips a port that nothing listens on |
| By hand | See "Real servers" in `docs/testing.md` | IPv4 and IPv6 from a second machine |

- The first two use `is_port_open`, try each port for 5 seconds, and look only at the address that was given on the command
  line. So the other IP version is not checked.
- **A normal run never checks from outside that SSH is closed,** also not on a locked machine, and on a `--machine-only`
  machine it looks at no port at all. It only logs in.
- **Both leave the check out when the address given is on the tailnet,** because the ports are meant to answer there, and
  they say so. **To have them checked, give the public address.** `is_target_on_tailnet` compares it with `tailscale ip`, and for a
  name it asks the machine at which address the connection arrived.
- `confirm_lockdown` also leaves it out for any other name, and at home with `fleet_home_network` set.

## Lockdown is never part of a normal run

The `lockdown` role carries the `never` tag, so it runs only when asked for by name. Closing public SSH is
safe only when something outside the machine then proves it can still log in over the tailnet, and a plain
playbook run has nobody to do that. How it works: "Role: lockdown".

## Installer

[`bootstrap/install.sh`](../bootstrap/install.sh) runs on the workstation and needs only `git` and `ssh`. It must
keep working on macOS's bash 3.2: no associative arrays, no `mapfile`, no `timeout`, and empty arrays only as
`${list[@]+"${list[@]}"}`. The scripts in [`bootstrap/remote/`](../bootstrap/remote) run on the VPS.

What happens, in order:

| Step | Where | Detail |
|---|---|---|
| Connect | Workstation | One shared connection, so a password is typed once. See "A first login whose sudo asks for a password" |
| Compare versions | Workstation | Stops when the clone is older than the machine. See "An older clone" |
| Copy | Workstation | `git archive HEAD bootstrap`. Uncommitted and untracked files never reach the VPS, and are listed as a warning |
| Check | `preflight.sh` | System, memory, disk, not already in use. Suggests a name and looks up the location |
| Ask | Workstation | Keys, name, location, user, domain, and roles with `--machine-only`: 6 questions at most. Saved in `/etc/fleet/bootstrap.yml` |
| Prove the key | Workstation | See "Not locking anyone out" |
| Run | `start.sh`, `run.sh` | `fleet-bootstrap.service` installs Ansible in `/opt/fleet-bootstrap` and runs the playbook |
| Follow | `follow.sh` | Prints the log from a byte offset, and reconnects as often as needed |
| Finish | Workstation | New login as the admin user, console password, panel ports closed from outside (Fleet host only), login over Tailscale on `fleet_ssh_port` or else 22. See "Looking from outside" |

### An older clone

`stop_before_downgrade` in `install.sh` compares `bootstrap/VERSION` of the last commit with two versions, both read on the
machine before anything is copied to it:

| Version | Where | Who changes it |
|---|---|---|
| Of the setup, so of the `fleet` program | `setupVersion` in `/etc/fleet/updater.json` | The `fleet_app` role |
| That runs | `current` in `/var/lib/fleet/updater/state.json` | The updater, also for the button and Go back |

- If the clone is older than either, the run stops. When `fleet_version` names a newer release than the clone's, that one is
  compared with what runs, so a repeated run does not stop. `--allow-downgrade` skips the check and sets `fleet_allow_downgrade` for this
  run. What then happens is in "Downgrading" in `docs/operations.md`.
- A run that is already going on does not get the option, and `install.sh` warns about that. How it reaches the roles: "Options for
  one run".
- `--lockdown` checks too, because it copies `bootstrap/` and runs a role. Reconnecting to a run does not: it copies nothing.
- `tasks/version.yml` of `fleet_app` checks the same, for a playbook without `install.sh`. **There, the roles before `fleet_app`
  have run already** when it stops, unless only that tag is asked for.
- A machine without Fleet (`--machine-only`) has neither file, so nothing is compared there. A file that is damaged, or missing
  while `status/installed.json` shows that Fleet ran, stops the run instead. Otherwise an old clone would pass, and without
  `state.json` the updater installs over the database without a backup.
- `sed` reads both files, so `install.sh` relies on one key per line. `tests/test_install_version.py` in the role covers this.

### Options for one run

`--build` and `--allow-downgrade` set `fleet_build` and `fleet_allow_downgrade` for one run, and must win over a value in
`/etc/fleet/bootstrap.yml`. `start.sh` therefore writes each to a file of its own in `host_vars/localhost/`, next to the link
`answers.yml`, and deletes it on a run without the option. **Ansible reads these files in the order of their names and the last value
wins, so a name must sort after `answers.yml`.** `allow_downgrade.yml` would not. In `hosts.yml` a value loses to every file there,
which is right for `fleet_repository`: the owner's setting wins over the clone's `origin`.

`run.sh` deletes both files when the run ends, because a playbook started by hand with the same inventory would still use them.

### How the installer knows a setting

`install.sh` does not read `group_vars/all.yml`. It has three sources:

| Source | What | When it is known |
|---|---|---|
| Constants at its top | `DEFAULT_FLEET_SSH_PORT` (5822), `DEFAULT_FLEET_PORT` (8443), `DEFAULT_PANEL_PORT` (8444), `DEFAULT_PULSE_PORT` (8445), `USED_PORTS`, `DEFAULT_UNDO_MINUTES` (5). They repeat values of the roles, so change both. A test compares the ports | Always |
| `saved_answer <name>` | One setting from `/etc/fleet/bootstrap.yml`: `fleet_admin_user`, `fleet_name`, `fleet_version`, `fleet_sshd_mode`, `fleet_rollback_minutes`, `fleet_hosting`, `fleet_home_network`, `fleet_owner_login`, and in `learn_ports` the SSH port and the three Serve ports | Only after a login |
| `remember` and `remembered` | `admin_user`, `tailnet_address`, `name`, `address` and `ssh_ports`, in a file per machine in `~/.local/state/fleet/` | Before the first connection, on this workstation only |

- `saved_answer` is one line of `sed`, not a YAML parser. It reads `name: value` on one line, and gives nothing for a
  setting that is not in the file. So `install.sh` needs its own copy of the default. Check the value with `matches`
  before using it.
- `ask_questions` writes only the settings that it asks for or has an option for. To ask for a new one, add the option, its
  pattern and its line there. Everything else is edited in the file by hand.
- **Something needed to log in cannot come from `saved_answer`.** Also store it with `remember`, as the SSH port is. A
  workstation that does not know the machine still needs a guess or an option: 5822 or `--fleet-ssh-port`.
- The logins are in `try_ports` (as the admin user, on `fleet_ssh_ports` and then 22), `connect_once`, `reconnect` and `lock_down`,
  which chooses `proof_port` for the two logins before and the one after.

### Where things are on the VPS

| Path | What |
|---|---|
| `/etc/fleet/bootstrap.yml` (0600) | The answers. While it exists nothing is asked. Edit it to change a setting |
| `/opt/fleet-bootstrap/` | The copied `source`, the Ansible `venv` and `collections` |
| `/var/lib/fleet/bootstrap/` (0700) | `pending` (a run has not ended), `playbook` (`central` or `machine`, used again when a later run names neither), `result`, `restart-requested`, `restarting-from` and `own-start` (see below), the inventory, the Tailscale auth key |
| `/var/log/fleet/bootstrap.log` (0600) | Output of the current or last run. The one before is `.1` |

The answers are host variables in the inventory, not `-e` variables. Extra variables would beat everything a role
sets, so the lockdown role could not set `fleet_locked_down` for the roles it includes.

### Runs that survive a dropped connection and a restart

The run is a systemd unit that is installed and enabled, not one from `systemd-run`: a transient unit is gone
after a restart, and the `base` role often needs one. The unit does nothing unless `pending` exists.

- **Dropped connection:** nothing happens to the run. The installer reconnects, or the same command attaches again.
  During a lockdown it reconnects only over Tailscale, and says when the machine undoes the change. Once `fleet_rollback_minutes` have passed, `find_ended_lockdown` also tries the public address, unless the target is an address on the tailnet.
  That login confirms nothing, it reads how the run and the undo stand. If the undo ran, the installer ends at once. If the run failed, it prints the rest of the log, which has the reason.
  An open port alone is no proof, because the lockdown may not have come that far.
- **Restart asked for by `base`:** Ansible cannot restart the machine it runs on. The role writes
  `restart-requested` and ends the play, `run.sh` restarts, and the unit runs the whole playbook again at boot.
  This is why every role must be safe to run twice.
  Right before the restart `run.sh` saves the ID of the running start in `restarting-from`, and at the next start, when that is another one, the new ID in `own-start`. `fleet-audit` compares it
  (`kernel.boot.started_by_setup`), so Fleet does not warn about the restarts of the installer, for which it has no job.
- **Restart or stop from outside:** `pending` stays, so the run continues at the next boot, or with the same command.
- **Cut off in the middle of a package,** such as by a power failure: apt then refuses everything until
  `dpkg --configure -a` has run, so `run.sh` does that first when it is needed.
- **Power failure:** files written in the last seconds come back empty. So everything is written to disk with `sync`
  before a run starts, after Ansible is installed, and before root is turned off. Without it, an empty `follow.sh`
  counted as success and an empty sudoers file left the admin user without sudo.
- **Failure:** `pending` is removed, so the machine does not retry by itself. The same command runs the playbook
  again from the top, where finished steps change nothing.

Whatever ends the installer, it says at which step. Answers from the VPS are read from the last line only, because some
providers print a greeting from `.bashrc`, which once made a new machine look like a finished one.

A run can be cut off between any two tasks, so a task that must follow a change cannot rely on `is changed` or on a
handler: the next run finds the file unchanged and skips it. That left new SSH ports and `fail2ban` settings written but
never loaded. The `sshd` role now compares the file with what is running.

`NEEDRESTART_SUSPEND` in the unit matters. On Ubuntu, `needrestart` restarts services after an upgrade, and would
restart this one in the middle of it.

### Not locking anyone out

The run turns off root and passwords, which is often the login the installer came in with.

1. The chosen public keys are added to the first login user's `authorized_keys`, and a new login with a key must
   work **and** use one of the chosen keys, before the run starts. Otherwise it stops. This also gives a way back
   after the restart when the first login used a password. The key stays there. For root that is harmless, because root
   is closed. A first login user that is not root keeps its key login and its sudo. The installer says so at the end and
   prints the command that turns the account off. It does not do it by itself. An account with an expiry date is not
   mentioned again. See "Turning off the first login user".
2. The `sshd` role logs in as the admin user for real, and uses sudo, before it turns root off. See "Role: sshd".
3. When reconnecting, root works until `sshd` has run and the admin user works after `user` has, so at most one
   login is refused. The installer never repeats a refused login, because `fail2ban` counts them. **One refused root
   login counts as 3,** because sshd writes three lines about it, so two are enough for a ban.
4. The final check is a new login as the admin user. The installer remembers that user and the Tailscale address in
   `~/.local/state/fleet/` on the workstation, so the same `root@<ip>` command works after root is closed. From
   another workstation: see "Coming back from another workstation". A workstation that does not know the machine tries the
   admin user on Fleet's SSH port before root, because that port answers only after Fleet's setup, when root is closed. Trying root first got
   the workstation banned as soon as someone followed the advice to add `--admin-user`. The machine's name is
   remembered too, for `--lockdown <name>`. After a lockdown the installer still tries the public address first, and
   gives up on it after 15 seconds per port.
5. A machine that does not answer is tried for 3 minutes, because it may be in the middle of its own restart, and for 15 minutes
   once a run has started. The time of the logins counts. Counting only the pauses made 3 minutes into over 20, because each
   silent port takes 15 seconds.
6. A connection that the SSH server **drops before it says who it is** is not a refusal, and is tried again for a minute, in every
   login. sshd does that with `MaxStartups` when bots have many logins under way: from 10 on by default, at random. Newer ones also do it for up to 10
   minutes to an address with refused logins (`PerSourcePenalties`). ssh then says
   `kex_exchange_identification`, but mostly only with `-v`, so every login runs with it. No key was looked at, so `fail2ban` counts nothing. A connection that ends later, without that
   word, can be a refusal, such as for an account that has expired, so the check of the chosen keys does not repeat it. The other
   logins do, because a machine that is still starting ends them in the same way (`pam_nologin`).

`tests/test_install_wait.py` in the `fleet_app` role covers 5 and 6.

All ports and the Tailscale address are checked against one host key name (`HostKeyAlias`). Without it, ssh asks
about an unknown host again for Fleet's SSH port.

### Coming back from another workstation

What decides how the installer connects is the file that `remember` wrote on this workstation, found by the host name that
ssh uses for the given one. The machine is not asked, because nothing is known before a login.

| Workstation | It tries, in order |
|---|---|
| Has the file | The admin user on the given address, then on the remembered Tailscale address, each on Fleet's SSH port and 22. If all are silent, the login that was given |
| Does not have it | The admin user (`--admin-user`, otherwise your name on this workstation) on Fleet's SSH port of the given address. If it is silent, the login that was given |

A refused login on Fleet's SSH port ends the run, because `fail2ban` counts it. `--lockdown` never tries the given address.

So after a lockdown, a workstation without the file must be given the Tailscale address. It never learns it from the public one:

```
./bootstrap/install.sh --admin-user <user> root@<Tailscale address>
```

- `root` is not used then: the admin user answers first. The workstation needs a key that the machine accepts.
- With `fleet_sshd_mode: off` only Tailscale SSH answers, on port 22, and the login that was given is used. If the Tailscale policy
  does not let `root` in, write `<user>@<Tailscale address>`, still with `--admin-user`.
- It is remembered under the Tailscale address, so later runs work with `root@<Tailscale address>` alone.
- The ports on the public address are not checked in such a run, and it says so. See "Looking from outside".

### Turning off the first login user

`usermod --lock --expiredate 1 --shell /usr/sbin/nologin <user>`. Each part is needed. Tested on Ubuntu 24.04 and Debian 13:

- **`--expiredate 1`** makes sshd refuse the key on every port, and sudo refuse the user ("account validation failure").
- **`--shell`** is for Tailscale SSH, which does not look at the expiry date when it runs a command. Without it the user still got a
  shell on port 22 of the tailnet address, without sudo. On the Fleet host any local user can sign in to Fleet.
- **What stays:** files over SFTP and port forwarding through Tailscale SSH, also to Fleet's own port. Both only for people whom the
  SSH rules of the Tailscale policy let log in as that user, whatever keys they have. Deleting the user ends that too.
- **`loginctl disable-linger` and `terminate-user`** end what runs already: sessions, and services of the user's own systemd,
  which go on without a login when lingering is on. The expiry keeps them, cron and `at` from starting again. Tested on Ubuntu
  24.04, Ubuntu 26.04 and Debian 13. A program that was started outside of a session goes on until a restart.
- To turn it on again needs the earlier shell, so the installer prints it. For an account that never had a password,
  `usermod --unlock` prints a warning and still does the rest.

### A first login whose sudo asks for a password

The first login can be root, or a user with sudo. When `sudo -n` fails, the installer asks for the sudo password once.
With `--yes` or without a terminal it needs `--sudo-password-file`.

- **It is needed only for the first login user.** The `user` role gives the admin user passwordless sudo, so later runs
  ask nothing, also when both are the same user. While `install.sh` runs it keeps the password in memory, so a reconnect
  asks nothing either. Starting the command again asks again only if the admin user cannot log in with sudo yet.
- `remote_root` sends the password as the first line of the input, and a shell on the machine reads it. **Do not
  replace this with a plain `sudo -S <command>`:** sudo leaves the line alone when it wants no password, and it would
  become input of the command, such as the first line of the answers file.
- That shell runs `sudo -v` with the password and then `sudo -n <command>`. Without a terminal, sudo remembers a login
  by parent process, so both must have the same parent. The `exit $?` at the end is needed: without it bash replaces
  itself with the last sudo, whose parent is then sshd. sudo-rs on Ubuntu 26.04 works the same way.
- **A wrong password is sent once,** and the check comes before anything is copied. With `pam_faillock` it still counts
  as 2 failures on Debian 13 and Ubuntu 24.04, because sudo asks again by itself and gets no answer. sudo-rs counts 1.
  No supported system turns `pam_faillock` on by default. Where it is on, the usual limit is 3. When the connection breaks
  before the whole line has arrived, nothing is sent to sudo. sudo's own message is shown only for this first check.
- **Not supported:** `timestamp_timeout=0`, where sudo remembers nothing, and `requiretty`. Both stop with an error
  before anything is changed. With `requiretty` only sudo's message above the error shows the reason. sudo-rs knows no
  `requiretty`. A second factor for sudo is not supported either, and with `rootpw` or `targetpw` root's password is needed.
- **`bash -x install.sh` prints the password** and the Tailscale key. Do not share such output.
- **When the first login user is also the admin user,** a file in `/etc/sudoers.d` that sorts after `90-fleet` and gives
  that user sudo with a password wins over Fleet's. The `sshd` role then stops before it turns root off. Remove that rule
  and run again.

### "Already used for something else"

`preflight.sh` refuses a machine when a program other than the SSH server accepts TCP connections on an address
that is not loopback, when Docker or Podman containers exist, or when it finds Dokploy, Proxmox, Kubernetes or
Coolify folders. The ports of the SSH server and what Tailscale listens on do not count, and the SSH server may be stopped or
missing. It is checked only while `/etc/fleet/bootstrap.yml` does not exist. There is no override on
purpose: machines in use are for Phase 6.

### Secrets

- `--tailscale-auth-key` takes a **file**, and refuses a key, because arguments are visible in `ps`.
  `<(command)` works. The key goes over ssh's input to a 0600 file and is deleted after a successful run. After a
  failure it stays, so that the next run can continue.
- `--dokploy-key-file` is the same for the API key of Dokploy, which `--pulse` needs. Without it the installer asks, before it changes anything. Both keys go
  over ssh's input as two lines, and `start.sh` writes them into the same file, which only root can read. After a failure it stays there for the next run.
- `--sudo-password-file` takes a **file** too, refuses one that other users can read, and works with `<(command)`. The
  password must be on one line. It is never written to the machine. See `docs/security.md`.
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
- `--update` does not exist yet. The normal command with a newer clone updates Fleet, see `docs/operations.md`.
- `--restore` does not exist yet.
- `sudo fleet setup` does not exist yet. [The `fleet` command](operations.md#the-fleet-command) lists the ones that do.

### From a workstation with Ansible

`hosts.example.yml` shows the inventory. Read-only commands in the roles have `check_mode: false`, and steps that
need the user or `fail2ban` ignore errors in check mode only. Without that, `--check --diff` stopped halfway, on
new and finished machines alike. Keep it that way: the preview is a step of `guides/without-fleet.md`.

These cannot be previewed before a program is installed. They say "No preview" and end: `tailnet_services` before Fleet, `tailscale` before Tailscale, `firewall` before UFW and
the undo tool, `docker`, `dokploy_panel`, `dokploy_remote` and `fleet_app` before Docker. On a machine that has not joined the tailnet, or whose
`tailscaled` is stopped, `tailscale` previews everything but the joining and the record of the addresses.
Only in a preview, the panel's firewall check reports a missing firewall and continues.

## Role: base

Hostname, `/etc/hosts`, full upgrade, standard packages and time sync. The clock of every machine is
set to UTC (`Etc/UTC`), so that logs of different machines line up. `fleet_timezone` does not change the machine: it is how
Fleet shows times until the owner saves another timezone in **Settings > General**, and where the first times of its schedules are meant. Schedules are kept in UTC. When it is not a timezone, the role stops before it changes anything.

- **`99-fleet.cfg` keeps cloud-init away from the hostname and `/etc/hosts`.** `preserve_hostname: true` is enough for the first.
  `manage_etc_hosts: false` is not enough for the second: cloud-init reads user data first, then vendor data, then `cloud.cfg.d`,
  then `cloud.cfg`, and the first value that it finds stays (`ConfigMerger` in its `helpers.py`). Proxmox sends `manage_etc_hosts: true` in the
  user data, and the module `update_etc_hosts` runs at every start. So the file also has the list `cloud_init_modules` of
  `cloud.cfg` without that module. A list is replaced as a whole, not joined, and Proxmox sends none.
  - The list differs between Debian and Ubuntu, so the role reads it from `cloud.cfg` at each run. A module that a newer cloud-init
    adds runs only after the next run of the role.
  - DigitalOcean's vendor data (in its metadata documentation) has `manage_etc_hosts: true` too, and `[update_etc_hosts,
    once-per-instance]` in `cloud_config_modules`. That list wins over Fleet's, but the module has run there before Fleet comes.
  - Not used: a changed `/etc/cloud/templates/hosts.debian.tmpl`, which an update of the package can replace, and
    `cloud-init.disabled`, because the network of a virtual machine and `fleet-audit` need cloud-init.
- It restarts when `/run/reboot-required` exists, or when this run's upgrade brought a newer kernel. The kernel is
  compared only after an upgrade. Always comparing could restart a machine with an unusual kernel forever.
- Time sync is set up only if the system has none, so an image with chrony keeps it. `time_sync` installs and starts systemd-timesyncd where `timedatectl` says that time sync is off, and does nothing where it is on. So it never
  restarts a program that is on and cannot reach its time servers.
- **Before a restart of a machine whose public SSH is closed it looks at the files of UFW,** with `fleet-audit --ssh-after-start`, right before the restart, and stops when the start would open SSH or nobody can tell. `remote/run.sh` asks once more before it restarts the machine that it runs on.
- **Before it upgrades the packages of such a machine** it installs the package guard (see "What loads the files of UFW"), and names a line that waits in them. It upgrades all the same, because the guard keeps UFW from loading it.
- The tags `hostname` and `time_sync` run only those tasks, for **Fix it**. The whole role upgrades all packages and may restart the machine. A new task that one of them needs gets the tag too.

## Role: automatic_updates

Security updates every day with `unattended-upgrades`, only from the security sources of the distribution. It never restarts the machine.

- `52fleet-unattended-upgrades` clears the distribution's own list first, because apt adds lists together.
- `fleet_automatic_updates: false` writes "off" and leaves both timers of apt running: `apt-daily.timer` refreshes the lists, without which nobody can count what waits.
- `fleet_automatic_updates_time`, such as `"03:40"`, is in `fleet_timezone`, so it follows summer time although the clock of the machine is UTC. For the machines that Fleet sets up, Fleet passes `UTC` and a time in UTC. The role stops when the machine does not know that timezone. It replaces the time of `apt-daily-upgrade.timer` with a file in
  its `.d` folder. Empty takes that file away, and the system's own time with its random delay counts again.
- **A new time never starts the updates at once.** The timers are `Persistent`, so systemd would catch up a time that has passed since the last run. The role first sets the stamp of the timer to now. Whether the timer needs its new time is asked of systemd (`NeedDaemonReload`), so a run that was cut off after it wrote the file is repaired by the next one.
- Left out are all packages whose name starts with `docker`, `containerd`, `runc` or `tailscale`. Those of the distribution count too, and Ubuntu and Debian do have them in their security sources. `leftOutPackages` in
  `src/shared/machineUpdates.ts` has the same list for the page, and a test compares them.
- On a machine whose public SSH is closed the role also installs the package guard: see "What loads the files of UFW".
- `Automatic-Reboot` is `false`, also when a file of the image says otherwise. `/run/reboot-required` is only reported.
- The role runs with the tag `base` too, so the step `base` of a setup in Fleet does what it did before.

## Role: user

The admin user, SSH keys, passwordless sudo and a console password.

- Keys are added, never removed, because `dokploy_remote` adds one to the same user.
- The password is made by a shell on the machine and never passes through Ansible. It is set only when the user has
  none. It is kept in `/run/fleet/console-password`, in memory only, until `install.sh` shows and deletes it.
  Nothing is lost if it disappears: `sudo passwd <user>` sets a new one.
- Shell code inside a task must not contain `${#`: Jinja reads `{#` as the start of a comment.

## Role: sshd

Which ports, and who can reach them: "The SSH ports".

- Run from a workstation, the role switches Ansible to the admin user **before** it changes anything. If that login
  fails, the play stops with root still open.
- **It stops before its first change while an undo waits,** because that undo would put the old settings of SSH back after the run. Two undos do not stop it: that of the lockdown
  role, which includes this one, and that of the role `firewall` when it comes later in the same run, because it then finishes its own change and confirms it. With `--tags sshd` alone or `--skip-tags firewall`
  nobody would confirm it, so then it stops the role too: run the whole setup, or undo that change first. **Fleet's jobs run each role by its tag,** so a new job within minutes after one that was cut off in the
  step `firewall` stops at the step `users`. "Run again" on the old job begins at the firewall, and goes on.
- **It starts the wait of that undo of `firewall` again,** so that it hardly ever runs between the two roles and takes the settings of SSH back unnoticed. That still happens when `tailscale`, which comes between them, needs longer than
  `fleet_rollback_minutes`. When the undo has begun already, arming fails with "an undo has begun" and the run stops.
- **Where an undo tool is installed, the role first brings it up to date,** with `undo-tool.yml` of the role `firewall`, and only then asks it. It leaves the ports in `/etc/default/fleet-rollback` as they are, because SSH does not listen on a new `fleet_ssh_port` yet. Where 0.1.3 left
  none, it writes 22 and those of `sshd -T`: without them the tool assumes 5822, takes a good saved state with another port for one that does not work, never finishes, and would stop every setup. In a preview the old tool
  stays, so the preview does not stop at an undo. The one of 0.1.3 takes what a cut-off confirmation left for an armed undo, so
  every setup would stop for ever, and its `run` can delete live files. A new machine has no tool yet, and gets it from the role `firewall`.
- `Port` lines add up across files, unlike other settings, so the role turns off every other one. A forgotten
  `Port 22` would otherwise survive lockdown. **The same goes for `ListenStream=` lines of `ssh.socket`,** in its own unit file and in `ssh.socket.d`, on every system. The
  role comments them out with `# Set in 00-fleet.conf: ` and the task "Say which ports were turned off" names them.
- **Where the ports of `ssh.socket` come from:** Ubuntu 24.04 and 26.04 have `sshd-socket-generator`, which makes them from `sshd_config` at every start. A line of somebody else would be added to those, or an empty one would
  remove them, so all are turned off. Debian has no such program, and its socket is off unless somebody turns it on. Then the role gives it the ports in `ssh.socket.d/fleet.conf`, because otherwise the next start would open port 22 alone.
  Debian's systemd also refuses to restart the socket while `ssh.service` runs, so the role stops the service first. Open sessions stay.
- **systemd listens for other programs too,** such as rpcbind and Cockpit. A socket that is not `ssh.socket` counts only when an SSH server greets behind it, so a machine with NFS can be locked down.
- **It never accepts another port.** When SSH still listens on one afterwards, such as from a second sshd or a socket of another name, the role fails and names it.
- `sshd -T` is checked before the restart, for the admin user and for root, because a `Match User root` can leave root
  open. If another file wins, the running server is not touched, and `00-fleet.conf` goes back to what it was: without
  it, the next restart would open root again. On a first run it is removed, and the other `Port` lines come back.
- [`prove_login.yml`](../bootstrap/roles/sshd/tasks/prove_login.yml) then logs in with a temporary key and runs `sudo`,
  through `sshd -i`, which reads the new files but opens no port. **Do not replace it with more `sshd -T` checks.** These
  all passed `sshd -T` and locked everyone out, or left a user without root: `AllowUsers`, `AllowGroups`, `DenyGroups`,
  another `AuthorizedKeysFile`, `AuthenticationMethods`, an existing user with an expired account or password, with user
  number 0, or with a home folder that others can write to, `/etc/nologin`, a sudoers file without `sudoers.d`, a later
  sudo rule that asks for a password, and `requiretty`.
- The proof sees no client address, so it cannot notice a `Match Address` block.
- `Port` lines in other files of `/etc/ssh` are left alone: they belong to the ssh client, or to a second SSH server that would
  move to port 22 without its line. When such a file is included, the check of the ports stops the role and names the port.
- **An SSH server that is installed but stopped is started and enabled,** with Fleet's settings from its first moment, such
  as on a machine that Fleet reaches only through Tailscale SSH. The role makes `/run/sshd` before it checks the settings,
  because only the running service makes that folder and `sshd -T` fails without it.
- When a check fails, the last line is the message of `sshd` itself or names the setting, also for a check in a loop.
- Ubuntu makes the ports of `ssh.socket` from `sshd_config` only when systemd reloads, so a restart of
  `ssh.service` alone keeps the old port. The role then waits until exactly the expected ports are listening.
- **A `ListenAddress` in another file stays,** as long as it brings no port of its own. With one, such a
  line ignores every `Port` line, and the role stops unless the ports come out exactly right.
- After lockdown only `fleet_ssh_port` is left. With `fleet_sshd_mode: off` as well, both the service and the
  socket are stopped and disabled, and the service is masked. Disabled is not enough: cloud-init on Ubuntu 26.04 asks for
  sshd at every start of the machine.
- **Only the lockdown role may turn the server off.** On a machine that is locked down already, a normal run with
  `fleet_sshd_mode: off` stops with an error. Otherwise it would close one of the two ways in without proof that the
  other works. Back to `tailnet` works in a normal run.
- With the server off, `/etc/tmpfiles.d/fleet-sshd.conf` keeps `/run/sshd`. The service normally makes that folder, and
  without it `sshd -T` fails. Then this role could not run again, not even to turn SSH back on.
- When SSH comes back, `ssh.service` is enabled before it starts. The other way round, systemd on Debian takes the running
  server for a stopped one (`inactive`, with a main process), and a later lockdown with `off` cannot stop it.
- `fleet_sshd_mode: off` without quotes is `false` in YAML. The roles and the installer accept both.
- `AllowStreamLocalForwarding` must stay on, which is sshd's default. Dokploy forwards a socket over SSH to monitor
  remote servers, and that stops working without it. The role does not set it, but fails if another file turns it off.
- `fail2ban` ignores the tailnet, over IPv4 and IPv6.

## Role: tailscale

Files: [`bootstrap/roles/tailscale/`](../bootstrap/roles/tailscale/). Pinned version: `fleet_tailscale_version`
in its defaults.

- **The key goes in on standard input** (`--auth-key=file:/dev/stdin`), so it is in no process list, file or
  journal entry. The task has `no_log`, and a second task shows Tailscale's own error with any key removed.
  Removing `no_log` would write the key to the journal, because Ansible logs every command's arguments there.
- **Without a key** the role starts `tailscale up` in the background, prints a line that starts with
  `Open this link to add the machine to your tailnet:`, and waits `fleet_tailscale_sign_in_minutes` (default 15). It waits in one
  command that prints nothing, so that the link stays at the end of the output. **Do not use `async` with `poll` there:** Ansible then
  prints `ASYNC POLL` every few seconds. The keepalive in `ansible.cfg` holds the silent connection when a workstation runs the playbook.
- **Already joined means no change,** except that Tailscale SSH is turned on when it is off. A different hostname or tag on a joined machine is left as it is.
  `tailscale set --ssh` needs `--accept-risk=lose-ssh`: without it, it refuses while somebody is logged in over the tailnet. It takes over port 22 of the tailnet address, never the port of Fleet.
- **A machine where Tailscale's install script ran:** its `tailscale.list` is removed first, because apt stops when two files
  name different keys for one repository.
- **Addresses** are recorded in `/etc/ansible/facts.d/fleet_tailscale.fact` as JSON with `ipv4` and `ipv6`. They
  come from `tailscale ip`, never from looking for a `100.x` address on an interface. Other roles read them as
  `ansible_local.fleet_tailscale.ipv4`, after facts are gathered again.
- **Tailscale may update itself past the pin.** When automatic updates are on for the whole tailnet, each new
  machine turns them on too. The role leaves this alone, and never downgrades a newer version.

## Role: firewall

Files: [`bootstrap/roles/firewall/`](../bootstrap/roles/firewall/). Why each rule exists: `docs/security.md`.
Needs the collection `community.general` (tested with 14.1.0) for its `ufw` module. Where it comes from: "Ansible and its
collections". The rules are listed in [`vars/main.yml`](../bootstrap/roles/firewall/vars/main.yml).

### Order inside the role

1. Stop on a Proxmox node. See "Proxmox nodes".
2. Stop, before changing anything, if another firewall is active: see
   [`find-other-firewalls`](../bootstrap/roles/firewall/files/find-other-firewalls). Rules of UFW, Docker, Tailscale
   and fail2ban are known. Anything else in a built-in chain, or another nftables
   table, is shown and stops the role. Without the `nft` command, nftables tables are not checked. `base` installs it.
3. Install UFW and `fleet-rollback`, then compare the machine with the wanted state. If they match, nothing is armed.
4. Check that the connection this run uses would be allowed again. Keep a copy of the first firewall in
   `/var/lib/fleet/firewall-before-fleet/`.
5. Arm the undo, apply, prove a new connection works, confirm.

The comparison in step 3 also stops the role when a rule with the comment `fleet` goes away and uncovers one that opens SSH to the internet, or that closes it to the tailnet or the home network. It asks `fleet-firewall-rules judge` of the role `firewall_rules`, which judges the rules as they are after the role: without what has the comment `fleet` and is not in the list of the role, and with what the list adds. In a preview it says in words what changes, and which rules begin to count when UFW was off.

**On a machine whose public SSH is closed it also looks at what UFW would load** (`judge-loading.yml`). When something must change, it makes the list of its `ufw` commands, lets `fleet-audit` try the files and these commands (see
"What the files of UFW would open" below), and stops before anything is armed when somebody could reach SSH afterwards who cannot now. It looks again once the undo is armed, because the undo loads the files as it has saved them. Then one program runs all commands (`fleet-firewall-rules apply`). It tries them once more first, and
runs none when a file of UFW is another one than at that look. After each command the files that UFW writes have to be exactly what the same command made of their copies, so a line that somebody adds meanwhile ends the run, and the undo follows at once. While UFW is off this is not compared, because turning it on changes more than in the copies, where it is on already. After the change it compares what lets SSH in, and runs the undo at once when something new does. The text names the line and its file. It is not asked when nothing must change, before the first lockdown, or while nothing keeps SSH out, as when UFW is off. A policy that refuses, or the reload guard of a run that was
cut off, does keep it out. So the installer, a setup and **Fix it** stop in the same way. The role `lockdown` asks the same in `check.yml` on a machine that is closed already, and the role `sshd` in a preview, because Fleet arms an undo after it.

If step 5 fails, nothing confirms, so the machine undoes the change by itself. An undo that is still armed counts as
"must change", so running the role again finishes the job instead of letting the timer undo it later. One that a person, an older version or another role has armed counts too, and arming then stops the role: otherwise the setup would say that
it worked, and the undo would take the firewall back afterwards. `proxmox_ssh` and `proxmox_firewall` do the same. Only the lockdown role, which arms it itself and refuses to begin while one waits, calls this role with its own undo armed.

### What "confirm" means

| Run from | Proof before confirming |
|---|---|
| Another machine | Ansible closes its connection and must open a new one |
| The machine itself (`ansible_connection` is `local`) | A network namespace on the machine opens new SSH connections through the real rules, as a stranger would. They must work before lockdown, and must fail after it. After lockdown Tailscale must also be connected |

The local run confirms by itself on purpose. Leaving the undo armed for the installer would be worse: if the
workstation dropped off, the undo would turn UFW off while later roles start Docker and the Dokploy panel. A
connection to the machine's own address proves nothing, because it uses the loopback interface, which UFW allows.

In that local proof, "open" is tried 5 times, because a busy SSH server drops new connections without a word
(`MaxStartups`). One try failed a correct setup while a test kept the server busy, as bots can. "Closed" means silence
only: a refused connection usually has already passed the firewall. So an owner's rule `ufw reject 22/tcp` makes the proof
fail, although it is safe. Use `ufw deny` instead.

### The exception for Fleet's worker

Containers cannot reach the ports 22, 5514 and 9427 on the tailnet. On the Fleet host `fleet_firewall_allows_worker_ssh` puts a rule for 22 and one for 9427 before
that, for the bridge `br-fleet-worker` and IPv4 only. `docs/security.md` says what it opens.

- **The name of the bridge is in more places:** `FLEET_BRIDGE` in `fleet-audit`, `dockerInterface` in
  `src/server/systemDetails/describeSections.ts`, `firewall_worker_bridge` in `roles/firewall/vars/main.yml`,
  `tailnet_services_worker_bridge` in `roles/tailnet_services/vars/main.yml` and `roles/fleet_app/files/compose.yaml`. A test of
  `fleet_app` compares the one of `firewall` with that file, and one of `audit` compares the one of `fleet-audit`.
- `central.yml` sets it for the whole play, because `lockdown` applies the role `firewall` too, and would take the rule away.
  `run.sh` therefore uses `central.yml` for a lockdown of the Fleet host.
- **A Fleet host cannot be turned back.** `install.sh --machine-only` on it takes both rules away, until the next run
  without that option. Fleet then reaches neither Tailscale SSH nor the log servers.
- **An update with the button does not change the firewall.** After one from a version without the exception, run `install.sh` again.
  Until then only the login through Tailscale SSH fails, and Fleet says why. A machine without the rules for 5514 and 9427 is not reported anywhere: `fleet-audit` compares the file with what is loaded, and not with the newest template.

### Called by the lockdown role

Lockdown sets `fleet_locked_down: true` and `fleet_firewall_leave_undo_armed: true` when including
this role. The role then skips the connection check and leaves the undo armed. Whoever ran lockdown proves access and
confirms.

### Rules that are not Fleet's

Rules are recognized by the comment `fleet`. If the owner already has the same rule without that comment, it stays
theirs: Fleet does not claim it, and never removes it. So an owner's own `allow 22/tcp` would survive lockdown, and
the lockdown role refuses to run while there is one.

### UFW's own files, and what is compared

- **`before.init` and `after.init` in `/etc/ufw` belong to the role** and replace what was there. They keep the machine
  closed during `ufw reload`. See `docs/security.md`, "Published container ports". The undo tool restores them with
  the rest of `/etc/ufw`.
- **`ufw status` does not tell whether UFW starts at boot.** After a reload that failed or was cut off, the rules can be
  loaded while `ENABLED=no` is in `ufw.conf`, and the machine would start without a firewall. The role compares that
  setting too, and also acts when a guard was left behind.
- **The comparison of the loaded Docker rules is text against text.** The template is written in the form in which
  `iptables -S` prints a rule. A rule written another way would make every run report a change.
- **`after.init` also puts the jump to `fleet-tailnet`** first in `FORWARD` of the `mangle` table. The role compares that place too, and
  fails while the undo is armed when the jump is not there after a reload. `docs/security.md` says why it is not in `DOCKER-USER`.

## The undo tool

[`/usr/local/sbin/fleet-rollback`](../bootstrap/roles/firewall/files/fleet-rollback), installed by the firewall role
and shared with lockdown, and with the roles `proxmox_ssh` and `proxmox_firewall`.

| Command | Effect | Exit code |
|---|---|---|
| `arm [minutes [role]]` | Saves the state, checks the copy, and starts the wait. Default: `fleet_rollback_minutes`, kept in `/etc/default/fleet-rollback` | 0, or 1 if nothing could be armed, such as without enough free space, or when somebody else than that role has armed it. Change nothing then |
| `extend [minutes]` | Starts the wait of an armed undo again | 0, or 3 if nothing is armed |
| `confirm [role]` | Cancels the undo and deletes the saved state. Refused with 1 when another role has armed it | 0, or **3 if nothing was armed, or the undo has begun and is not finished**: the change may be undone already, so treat it as a failure |
| `confirm lockdown` | The same, and marks the machine as locked down | The same |
| `run [directory]` | Restores now. Without a directory, from the armed state | 0, 3 if there is no saved state, 1 if a step failed, **4 if the saved state is damaged and SSH was opened instead** |
| `open` | Opens SSH on the ports in `/etc/default/fleet-rollback` and puts nothing back | 4, or 1 when SSH is open only until the next restart |
| `status` | JSON: `armed`, `armed_by`, `saved_at`, `seconds_left`, `last_run`, `blocked_by` (who has kept the undo waiting since its time is over, else `null`). `seconds_left` is also `null` for an undo without a deadline that can be read, such as one of an older version | 0 |
| `load` | For an owner who has written `before.init` or `after.init` of UFW: tries the files of UFW first and loads nothing when a line in them would open SSH. Then it loads them, asks whether somebody gets in to SSH now who did not before, and whether the internet does, and only then remembers the checksums of the two scripts in `/var/lib/fleet/ufw-loaded`. When a script has opened SSH, it loads the rules from before again, in memory only. On a machine whose public SSH is closed, a chain of its own (`fleet-load`, called from `mangle INPUT` and `raw PREROUTING`) refuses each new connection to SSH during all of it, except from the tailnet and containers. In `raw` it has only the ports on which SSH listens, because a container that publishes port 22 would be cut off there. It is part of the rules that `load` puts back after a script has opened SSH, and goes only once a look has found SSH closed without it. So SSH is not open during the load, however long a script takes, unless the script itself empties both tables. It needs `MANAGE_BUILTINS=no` in `/etc/default/ufw`, which is the default, and loads nothing otherwise. When `load` is killed, also between the stop of UFW and its start, the next `load` repairs the firewall. The chain stays until the next `load` or undo that finds SSH closed without it, or a restart. When something lets SSH in behind it, such as a rule that the script has left in `INPUT`, both leave it there, and the message has the commands that get rid of both. It arms no undo, because that would run the same script again | 0, or 1 when nothing was loaded or a script is not remembered. The text says why |
| `due`, `keep <directory>`, `prepare` | For the timer, the lockdown role and the firewall role | |

- Arming again while armed keeps the first saved state and starts the wait again **with the new time**.
- **A role confirms only what it has armed itself.** It gives its name to `arm` and `confirm`, and the undo remembers it. While the change of
  another role waits, `arm` and `confirm` with a name fail and change nothing. Before, `proxmox_ssh` confirmed a firewall change that
  `proxmox_firewall` had left half done, and the next undo then went back to that half. A role stops at the undo of somebody else also when it has nothing
  to change itself. The one exception is `proxmox_ssh` at that of `proxmox_firewall`, which comes later in the same run and finishes its own change. `extend`, and `confirm` without a name, are for a person and for the installer, and count for any.
- `last_run` stays after an undo, so Fleet can tell that one happened.
- **After an undo of a machine whose public SSH was closed, the tool looks at the rules that are loaded then.** When one lets SSH in from the internet, `result` is `open` and `ssh` is `open to the internet`, and the last line says "the undo ran, and SSH is open to the internet" with the rule. When `fleet-audit` is missing or cannot tell, `ssh` is `not known`. The roles, the installer and the jobs of Fleet pass that on. The undo does not try to close it: it has put back what was there.
- **The undo loads what it has saved.** When a file of UFW is another one after the load than in the saved state, it puts the file back and loads again, up to 3 times. Otherwise the undo counts as failed and is tried again.

**The time**

- **The deadline is written down when the undo is armed, and only `arm`, `extend` and `confirm` change it.** The timer looks every 15 seconds whether
  it has passed. systemd counts `OnActiveSec` again from every `daemon-reload`, and package updates reload systemd, so a timer with the
  whole wait in it could be put off for ever.
- The undo begins up to 20 seconds before the deadline, so that SSH is open by then.
- **Only root can hold its lock.** One `fleet-rollback` runs at a time, by a lock on `/run/fleet-rollback.lock`, which only root can open. It was in
  `/run/lock` up to 0.1.3, where any user of the machine could hold it and so keep the undo from running.
- **The earlier of two clocks counts:** the time of day, and the time since the start of the machine. So a clock that jumps ahead makes the undo
  come early, and one that jumps back does not make it late. A deadline that cannot be read has passed.
- **A restart does not begin the wait again.** When the deadline passes while the machine is off, the undo runs at its start. When the clock is wrong after the
  start, the wait is at most the whole time from the start on.
- `systemctl stop fleet-rollback.timer` by hand stops the undo until the next start of the machine. Only root can do that, and there is no second guard.

**When another program is stuck**

Once the time is over, nothing that another process holds or waits for keeps SSH closed.

- **A `fleet-rollback` that does not end:** the undo waits 5 seconds for the lock. Then it opens SSH in memory without the lock, which is safe beside another
  run because it only adds rules, and only then looks who has the lock and ends it: first with TERM, then with KILL. Another undo gets 120 seconds first. So SSH is open by the deadline or a few seconds after it.
  `blocked_by` in `status` and the journal name the holder.
- **The undo does not depend on ending anybody.** Whether a holder was found and ended or not, the undo puts a new lock file, which it has locked already, in the place of the old one, and does everything. A
  process that no signal ends, one that nobody can see, and many that take the lock again and again hold nothing then, or wait behind the undo. When it cannot make a new file, it goes on without a lock.
- **An ordinary user cannot delay it.** Before SSH is open, the undo looks at no other process. The search for holders reads only processes of root, because only root can open the lock, and ends after 3 seconds. The undo does not
  depend on what it finds. Listening ports are asked for by number, so ports that a user opens make no difference.
- **Holders are found by the device and number of the file,** in `/proc/<process>/fdinfo`, and not by its name. A container that has the `/run` of the machine under another name is found and that process ended. One that
  has a file of the same name in a `/run` of its own is left alone. When the holder is in a container, or cannot be found, `blocked_by` says so.
- **A run whose lock was replaced writes nothing any more.** `arm`, `extend`, `confirm` and an undo look before every step that arms, confirms or forgets whether the file that they have locked is still the one in
  `/run`. If not, they stop: `arm`, `extend` and `confirm` with exit code 3. So a confirmation that comes too late neither marks the machine as locked down nor cancels the undo. For the moment between that look and the step, the undo removes
  such a mark at its end, and arms itself again when it has to be tried again. A run that is through marks the lock file (mode 400) before it says so, and an undo replaces the file only before or after that step. A confirmation that ends or is replaced without that mark while an undo waits for it counts as none, also when it has turned the timer off already: the undo then puts the state back that was armed when it began to wait.
  One that got through while the undo waited stays. When something else ends a
  confirmation after it has turned the timer off, and no undo waits, the change stays too, although the command failed.
  An undo that is replaced by another one stops with exit code 1.
- **A holder that goes on after all** and confirms or extends before the lock is replaced: the next look of the timer takes the opening away again.
- **`arm`, `extend`, `confirm`, `keep` and `prepare`** wait 20 seconds for the lock, then fail, name the holder and have done nothing. `run`, `open` and
  `fleet-restore-ssh` get past it as the timer does.
- **Every call of systemctl, ufw, iptables, sshd and pvesh has a time limit** of 30 seconds, and `sync` one of 20. Copying files, also below `/etc/pve`, has none: SSH is open before that, and the next run of the timer ends one that hangs. The tool never waits for a `sync` of everything, which also waits
  for a server that the change has just cut off. It syncs the file systems of `/var/lib/fleet`, `/etc` and, on a Proxmox node, `/var/lib/pve-cluster`.
- **When such a `sync` does not end in time,** nothing is armed for the first time and nothing is confirmed, because a power failure could lose what is not on the disk.
  An undo opens SSH and is tried again. When only the removal of the saved state cannot be synced, the state stays: a power failure can then bring the undo back, and it has
  all that it needs.
- **Another program that keeps `/run/xtables.lock`:** only the older variant of iptables has that lock, which Proxmox uses. After 10 seconds the undo uses another lock file and changes the
  rules anyway. **`/run/ufw.lock`:** the undo does not need the `ufw` command, except when it cannot use the saved state. SSH is then open in memory, and `ufw allow` is tried again
  until the lock is free.
- **The worst case** is about 15 seconds after the deadline: 5 for the lock of a stuck run and 10 for that of iptables.

**When something is in the way**

- **The undo needs no free space.** Arming writes everything beforehand: the saved state, and a second copy in `/etc/fleet-rollback/`, on the file system of the files that
  it replaces. The undo moves those into place, which works with 0 bytes free. Results and the deadline are written over files of a fixed size.
  `arm` refuses when there is not enough space for all that and 20 MB more, before anything is changed.
- **SSH comes first.** The undo makes sshd listen and lets it through the firewall before it restores the rest, with rules that have the comment
  `fleet-undo` and exist only in memory. They are removed when everything is back. The exception is a state that was saved on a machine that was locked down already: then
  nothing opens.
- **It is tried until it has succeeded.** After a failure the state stays armed, and the tries come after 15, 30, 60, 120 and 240 seconds and then every 5 minutes. A restart tries again at once.
- **The saved state is checked before anything is touched,** against `manifest`. When it is damaged, nothing is deleted or put back. The undo opens SSH on those of 22 and `fleet_ssh_port` on which it listens,
  leaves everything else as it is, removes the mark of the lockdown, because the next run of the roles would close SSH again, moves the state to `/var/lib/fleet/rollback/damaged`, and says `"saved_state": "damaged"` in `last_run`. That opens SSH also on a machine
  that was closed before: it is the only way in that is left to offer.
- **Turning the timer on or off is the one step that arms or confirms.** Files that a power failure leaves behind before or after it mean nothing, and the timer alone opens nothing.
  `fleet-audit` tests the same as the tool (`read_undo`), or such files would make every later lockdown refuse.
  The tool reads the link in `timers.target.wants` and does not ask systemd: an answer that fails would look like a confirmation.
- An undo that has begun can no longer be confirmed: the rules in memory could be the only way in.
- **SSH is proven and not assumed.** Before the running server is stopped, `sshd -t` has to accept the restored settings, and afterwards a server has to listen. When one
  of them fails, the files from before this try come back, which the undo has only moved aside, and SSH is opened instead of restoring the rest. The same broken files are not tried again until
  the next restart. When no settings are left that work, the undo writes a small `sshd_config`: logins with a key only, no passwords, root with a key only. The one
  from before is in `/var/lib/fleet/rollback/sshd_config.refused`. `last_run` and the journal say `open` or `open until the next restart` only when a server answers and the loaded rules let a new connection in on every port of SSH that listens, else `not open`.
- **A state has what is on disk, not what systemd has loaded.** When somebody deletes the file with the ports of `ssh.socket` on Debian and does not stop the unit, it stays active, but systemd closes its port at the next reload, which `systemctl disable`, `arm`
  and apt cause too. The undo starts the unit again, and it then listens on 22, the port of the package. The next setup stops because SSH listens on another port than it should. The way out: `sudo systemctl disable --now ssh.socket`, then
  `sudo systemctl enable --now ssh.service`, and run the setup again.
- **The way in must hold without the rules in memory.** When SSH is opened instead, and after `fleet-restore-ssh`, the tool walks through the loaded rules and through those that UFW loads at the next start, for both
  families and each port on which SSH listens. A rule that refuses everybody before one lets them in is in the way, such as `ufw deny proto tcp to any port 22,5822`. The tool then puts Fleet's rules first with `ufw prepend`. When
  that does not help, as with a rule in `before.rules` or one made with `iptables`, the rules in memory stay, the undo stays armed and is tried again, and the journal names the rule. When somebody has emptied the chains in memory
  (`iptables -F`), it loads those of UFW again. A rule counts for a new connection from the internet: rules for single sources, for limits, for other network cards than that of the default route, for addresses that the machine
  does not have, and for damaged packets keep nobody out. A condition that the tool does not know counts against the way in, so a rule with one can be named although it does no harm. With `IPV6=no` in UFW only IPv4 is
  looked at. Not judged: tables of nftables that iptables does not show, the tables `raw` and `nat`, and a program behind `-j NFQUEUE`.
- **A saved state that a release of Fleet up to 0.1.3 has made** has no `paths`. What it lacks can be damage, so it only adds and replaces files and never removes one, except the mark of the lockdown. The first run of the firewall or
  the lockdown role adds a manifest (`prepare`), which protects what is there but does not make true that the rest did not exist. That is the same task that brings this version of the tool, so no
  machine has the new tool and an unprotected state, unless its disk was too full for `prepare`.
- **Fleet's own `00-fleet.conf` must be whole in such a state,** also when it has a manifest, because `prepare` of 0.1.4 made one for a damaged state too. Every version up to 0.1.3 wrote the same settings in it, the
  last one at the end, so the file is whole when it has them all: a port, no root login, no passwords, keys. Cut off or empty it is still valid for sshd, and then SSH listens on 22 alone and root can log in where another file allows
  that, as in images of DigitalOcean. The file may be missing only when the live machine has none either. Otherwise the state counts as damaged: the live files stay and SSH is opened.
- **Such a state cannot show that its `sshd_config` was cut off,** and a short one is valid: sshd then uses its defaults, such as port 22 alone and passwords. So its settings of SSH are used only when all of this is true: a
  main file that differs from the live one ends with a line break and has the `Include` line for `sshd_config.d` when that folder has files, sshd uses one of the ports that the undo opens, no kind of password login goes on that was off,
  no `AllowUsers`, `AllowGroups`, `DenyUsers` or `DenyGroups` is gone, root does not get in further than with the live settings, and `PermitRootLogin`, `UsePAM` and `Subsystem` differ from the live ones only when a file says so. Else the live files stay, SSH is opened, and `last_run` says `incomplete` and `damaged`. So it does not turn passwords on again where that was intended. Other settings, such as `Match` and `ListenAddress`, are not compared: a file that was cut exactly at a line break and lost only those is used.
- **An undo that an older version has armed** has no deadline that this tool can read, so it counts as due: it runs at the next look of the timer, early and never late. Until systemd has loaded the new units, its old timer goes on, so nobody knows how long it still waits. No role takes it over or confirms it. Every setup stops at it, in the role `sshd`,
  and has to be started again once it has run. **Do not just repeat `install.sh`:** `start.sh` reloads systemd, and on a machine on which no lockdown was ever started the old timer stays, whose whole wait every reload begins again. Wait
  without starting a setup, or run `sudo fleet-rollback run`, which is the new tool once a setup has stopped at "Stop while an earlier change waits". After `--lockdown`, or a setup that failed earlier, it can still be the old one: do not use it then.

**What it restores**

- It takes about 15 seconds to finish once it starts.
- `confirm` and `run` write everything to disk before and after they delete the saved state. Without it, a power cut
  right after a lockdown was confirmed brought the undo back, and public SSH opened again 5 minutes later.
- On a machine marked as locked down, UFW is saved as on even if it was off, so that an undo never opens it.
- On a Proxmox node it restores Proxmox's firewall instead of UFW: `/etc/pve/firewall/cluster.fw` and the node's `host.fw`. `/etc/pve` refuses
  every change of an owner or a mode, so these are written with `cat`. When they cannot be restored, the firewall stays off until the next
  try, because with the new files it would keep the way in closed.
- It does not restore Tailscale. It brings back the way in that existed before.
- Undoing the first run of the firewall role turns UFW off and removes Fleet's Docker rules, those for the tailnet too.
- **Undoing the run that brought `fleet-tailnet`** to an older machine brings the older files back. The loaded rules for the tailnet stay
  until the next restart, because without them containers could use the Tailscale SSH rights of the machine. Run the role again.

**Saved state**, in `/var/lib/fleet/rollback/` (root only):

| Path | Content |
|---|---|
| `saved/complete` | Time of saving, UTC. Written last. Without it the state is not valid and nothing is armed |
| `saved/manifest` | Type, mode, owner, link target and checksum of everything in the state |
| `saved/paths` | The files and folders that the state covers |
| `deadline` | When the undo is due, on both clocks, and which start of the machine that was |
| `owner` | The role that has armed it. Empty for a person |
| `begun` | A link to the state that is being restored. While it exists, the undo is armed and tried again |
| `saved/files/<original path>` | Copies of `/etc/ufw`, `/etc/default/ufw`, `/etc/ssh/sshd_config`, `/etc/ssh/sshd_config.d`, and `/etc/systemd/system/ssh.service.d`, `ssh.socket.d` and `ssh.socket`. Also the lockdown mark, `/etc/ansible/facts.d/fleet_lockdown.fact`. On a Proxmox node its two firewall files and `pve-firewall.service.d` instead of UFW's. One that did not exist is missing here, and is removed again on undo when `paths` names it |
| `saved/units` | One line each for `ssh.socket`, `ssh.service` and `ufw.service`, or `pve-firewall.service` on a Proxmox node: name, `is-enabled`, `is-active` |
| `last-run.json` | Result of the last undo: `result` is `restored` or `incomplete`, and `saved_state` and `ssh` say what was done. `ssh` is `as before`, `open`, `open until the next restart` or `not open` |

`confirm` deletes `saved/`. The lockdown role keeps a copy of it for `fleet-restore-ssh`, which is
`fleet-rollback run <that folder>`.

### What `status` prints

`sudo fleet-rollback status` prints one line of JSON and ends with 0. It takes no lock, so it also answers while another run is at work or stuck. While a lockdown waits for its confirmation:

```
{"armed":true,"armed_by":"lockdown","saved_at":"2026-12-30T08:05:12Z","seconds_left":284,"last_run":null,"blocked_by":null}
```

| Field | Means |
|---|---|
| `armed` | An undo waits, or has begun and is not finished |
| `armed_by` | The name that was given to `arm`: `firewall`, `lockdown`, `proxmox_ssh` or `proxmox_firewall`. Null when nothing is armed, when a person armed it without a name, and when an older version did |
| `saved_at` | When the state that an undo goes back to was saved. UTC, whole seconds, always in this form with a `Z` at the end. Arming again and `extend` do not change it. `unknown` when the state has no readable time. Null when nothing is armed |
| `seconds_left` | Whole seconds until the deadline. The undo begins up to 20 seconds before it. 0 when the time is over or the deadline cannot be read. Null when nothing is armed |
| `last_run` | The content of `last-run.json`, below. Null when no undo has ever run here. It stays after a later `arm` or `confirm`, so compare `finished_at` with the one from before to see whether an undo ran meanwhile |
| `blocked_by` | A text that says what is in the way of the undo, such as `fleet-rollback due (process 1234, for 40 seconds)` or `an opening that could not be removed`. Null when nothing is. From `/run/fleet-rollback.blocked`, so it is gone after a restart |

The app reads it in `src/worker/lockdown/undoState.ts`. It ignores fields that it does not know, so a new one is safe there.

**`/var/lib/fleet/rollback/last-run.json`** has only the last run: each one writes over it, and there is no history. It is one line, filled up with spaces to 300 bytes, so that it can be written on a full disk:

```
{"finished_at":"2026-12-29T21:14:40Z","saved_at":"2026-12-29T21:09:31Z","result":"restored","failures":0,"saved_state":"usable","ssh":"as before","was_unconfirmed":true}
```

| Field | Means |
|---|---|
| `finished_at` | When this run ended. UTC, in the form of `saved_at` |
| `saved_at` | When the state that it went back to was saved, or `unknown` |
| `result` | `restored`, or `incomplete` when a step failed or SSH was opened instead |
| `failures` | How many steps failed |
| `saved_state` | `usable`, or `damaged` when it was not used: it is damaged or missing, or SSH does not work with its settings |
| `ssh` | `as before`, `open`, `open until the next restart` or `not open` |
| `was_unconfirmed` | `true` when the change that was undone still waited for its confirmation. `false` for `fleet-restore-ssh` and for a copy of a state that was confirmed. Releases up to 0.3.0 do not write it |

Releases up to 0.1.3 wrote neither `saved_state` nor `ssh`. Who writes the file:

| Run | Writes it |
|---|---|
| The timer, and `run`, with or without a folder | Yes. Each try of an undo that did not succeed writes it again |
| `fleet-restore-ssh` | Yes. It is `run /var/lib/fleet/before-lockdown`, and `open` when that folder does not exist. When the state in the folder is damaged, `run` opens SSH itself, or uses that of an armed undo |
| `open` | Yes, with `incomplete`, and `damaged` for the state that it did not use |
| `run` that finds no saved state (exit code 3) | No |
| `arm`, `extend` | Only when they undo the change themselves: the armed state is damaged, or the wait cannot be started again |
| `confirm`, `keep`, `prepare` | No |

### The program, its tests and who installs it

- **It is one bash script** without a version number of its own. A version in this file, such as "up to 0.1.3", always means a release of Fleet: the one whose `install.sh`, roles or worker last set up the machine.
- **Tests:** `bootstrap/roles/firewall/tests/test_fleet_rollback.py` runs the real program on the small machine that `machine.sh` beside it makes, with stand-ins for systemd, UFW and the rest. A new case is a method there. How to run them:
  "Checking bootstrap/ without a server" in `docs/testing.md`.
- **`firewall/tasks/undo-tool.yml` installs it,** with `/etc/default/fleet-rollback` (`MINUTES` and `SSH_PORTS`), and on a machine with the mark of the lockdown also `fleet-restore-ssh`. Then it runs `prepare`. Three roles include that file: `firewall`,
  `lockdown` and `proxmox_way_in`.
- **On a Proxmox node it comes from `proxmox_way_in`,** which `proxmox_ssh` and `proxmox_firewall` have as a dependency. The role `firewall` itself stops on a node. So a node whose setup never got to `proxmox_ssh` has no undo tool.
- **A node uses the undo but has no lockdown.** Nothing calls `confirm lockdown` there, so it has no mark, no `/var/lib/fleet/before-lockdown` and no `fleet-restore-ssh`.

## Role: tailnet_services

Always writes `/var/lib/fleet/app/status/dokploy.json`, with two addresses and no key: `address`, where the containers of Fleet reach Dokploy (port 3000 at the address of this machine in the network `fleet-worker`), and `panelAddress`, which
the owner opens. Dokploy publishes 3000 on every address. The role `firewall` lets containers through to it and nobody from outside. The role stops when Fleet is not installed.

It also runs Pulse on the Fleet host. `install.sh --pulse` writes `fleet_tailnet_services: [pulse]` into the settings and asks for an API key of the Dokploy
panel. Any other name in that list stops the role. A new machine refuses `--pulse`, because the panel needs its admin first.

| Step | What |
|---|---|
| Deploy | `fleet-pulse deploy` puts `pulse-compose.yaml.j2` into Dokploy, as the service Pulse in the project Fleet. Pulse answers only on `127.0.0.1:7655` and has a limit of 2 GB |
| Way for the worker | `fleet-pulse-worker.socket` listens on the address of the machine in the network `fleet-worker` and passes on to `127.0.0.1:7655`. A rule of UFW lets only that network in |
| Publish | Tailscale Serve on `fleet_pulse_serve_port` (8445) of the machine's own name, with `publish.yml` of `fleet_app` |
| Service | On a machine with `tag:fleet` it also offers `svc:pulse`. When that name answers, agents get it. Otherwise they get the machine's own name. What the owner has to do for it: "Pulse" in `docs/security.md` |
| Access | `fleet-pulse access` makes the admin with a random password and the tokens, and deletes the one that may do everything |
| Backups | `fleet-pulse-backup`, with `fleet-pulse-backup.path`, which waits for a request of the app, and `fleet-pulse-backup.service`, which also runs at each start of the machine |

| File | What | Who can read it |
|---|---|---|
| `/etc/fleet/private/pulse.json` | The password of Pulse's admin (`admin`), all tokens, and the checksum of what was deployed | root |
| `/etc/fleet/private/pulse-agent-token` | The token of this machine's agent | root |
| `/var/lib/fleet/app/status/pulse.json` | The two addresses, and the tokens for reading and for adding machines | root and Fleet's containers, which cannot change it |
| `/var/lib/fleet/pulse-backups/` | The backups, and `.journal.json` while one is made or restored. That file says what has to be undone after a power failure | root |
| `/var/lib/fleet/app/status/pulse-backups.json` | The list of backups and how the last one ended. No secret | root and Fleet's containers |
| `/etc/ansible/facts.d/fleet_pulse.fact` | Where the agent of this machine reports to, and where its token is. No secret | Everybody |

- **A run without the key keeps Pulse as it is** and changes nothing. When a newer Fleet brings another version of Pulse, or Pulse is stopped, it says so and goes on. `--pulse` repairs both.
- **The task that gets the key has `no_log`,** because Ansible writes the input of a command to the journal.
- `fleet-pulse` waits for the end of its own deployment in Dokploy. The old container goes on until then and would look like success.
- **A token that somebody deleted in Pulse is made again** by the next run.
- The rule of UFW has the comment `fleet pulse`. It is added with `run-commands.yml` of the role `firewall`, which arms the undo, tries on a closed machine what UFW would load with it, and proves a new connection before it confirms. The role `firewall` removes only rules whose comment is exactly `fleet`.
- `fleet-pulse` never prints a secret, and gets the key through its input.

**How `fleet-pulse-backup` works.** `sudo fleet backup` and `sudo fleet restore` end in it with `exec`, so that Ctrl-C and its undo work as if it was started alone.

1. **Backup:** writes the journal, asks for a start of the service, which waits for the lock and so notices when this program is killed, stops Pulse, copies the folder of the volume, starts Pulse, removes the journal. After that it checks every database of the copy with `integrity_check`, as the user `nobody` in `/var/lib/fleet-pulse-check` (outside `/var/lib/fleet`, which can be closed for that user), which also takes in what is still in a `-wal` file, and packs it. The file gets its name when it is complete and on the disk.
2. **The file** begins with `manifest.json`: the version of Pulse, each path with its owner, mode, size and SHA-256, and Fleet's password and tokens. `format` is raised when an older program could not read it.
3. **Restore:** unpacks beside the data, in `_fleet-restored` of the volume's folder, and compares everything. Only then it stops Pulse, saves the present data, and renames twice: the data to `_fleet-before`, the backup to `_data`. Then it starts Pulse, runs `fleet-pulse access` and tries Fleet's token. The journal gets `done` before the old data is removed.
4. **Cut off anywhere,** the service puts back `_fleet-before` when it is there, with the old password and tokens. It tries 3 times, and for ever on a full disk. A test cuts it off at every change of a file: `test_a_power_cut_at_any_point_leaves_the_old_data_or_the_restored_data`.

**What it tells others.** `fleet-pulse-backup status` prints one line of JSON, `{"lines": [...], "problems": [...]}`, which `sudo fleet status` shows. `status/pulse-backups.json` is for the app: `runningSince` (null when none runs), `last` (how the last one ended), and
`backups`, the newest first, each with `name`, `reason`, `createdAt` and `sizeBytes`. Its form in the app is `pulseBackupReportSchema` in `src/shared/pulseBackups.ts`.

`fleet-pulse deploy` takes the same lock, and refuses only while the data from before a restore is not back.

### Changing the version of Pulse

Read in Pulse's own docs again whether its data still has to be copied while it is stopped. Before you try the new version, run `sudo fleet backup`: a newer Pulse can change its data, and an older one may not read it any more.

Change the image with its digest in `roles/tailnet_services/vars/main.yml`, and the version with both checksums in `roles/pulse_agent/vars/main.yml`. Then compare the answers with "Pulse" in `docs/integrations.md` on a disposable
machine and record `tests/recorded/pulse.json` again. An older agent goes on working until its machine runs the role again.

## Role: pulse_agent

Installs the agent of Pulse on any machine but a Proxmox node, which Pulse reads through its API.

- `fleet_pulse_url` and `fleet_pulse_token_file` say where it reports to and where its token is. Fleet gives both. The Fleet host has them from `tailnet_services`. Without an address the role is skipped.
- **It first connects to Pulse from the machine,** for at most 25 seconds, and stops before it installs anything when the tailnet does not let it through. Only when that works it asks a question, with 60 seconds for each answer, because Tailscale can need long for its first certificate. Without the first look a setup waited 4 minutes here for nothing. On the Fleet host, where the agent is there already, it leaves it as it is and goes on.
- One program with a checksum, in `/usr/local/bin/pulse-agent`, as the user `pulse-agent` in `pulse-agent.service`. `fleet-audit` knows that name.
- The token is copied to `/etc/pulse-agent/token`, readable by root and the agent. Fleet puts the source into `/run`, so it is gone after a restart, and a run without it keeps the copy.
- With Docker on the machine, the unit gives the agent the group `docker`. Its user is not a member in `/etc/group`. When Docker is installed later, run the role again.
- A second run changes nothing. Tested on Ubuntu 24.04 and Debian 13.

## Role: logs

Keeps the journal on the disk, and sends a full copy of it to each log server. Runs on every machine, also on Proxmox nodes (`proxmox.yml`).

```
containers (journald log driver), services ─► journal ─► systemd-journal-upload ─► vlagent ─► log server 1
                                                                                     └► a buffer for each ─► log server 2
```

- **Always:** a journal on the disk of at most 1 GB, and room for 100,000 lines in 30 seconds for all containers together. Docker sends them as one service, and with the default of journald one noisy
  container silenced all others for the rest of the 30 seconds. systemd gives a limit to journald only when a service starts, so the role also writes the two links in `/run/systemd/units` that journald
  reads. Docker is not restarted.
- **No handlers.** A run that is cut off before its handlers would leave `vlagent` without a new log server, and the next run would find every file as it should be. Each service writes the
  checksums of its files to `/run/fleet/started` when it starts (`remember-start.j2`). `list-outdated.py` names those that run with others, and the role restarts them. No time is compared, because a clock can be set.
- **Only root and `vlagent` reach `vlagent`.** It listens on a socket of its own, `/run/vlagent/http.sock`. On a port, every user of the machine could send lines in the name of any service. `systemd-journal-upload` can only use an
  address, so it runs in a network of its own (`PrivateNetwork`), in which `fleet-journal-way.socket` listens on `127.0.0.1:9429` and passes everything to the socket. On the machine itself nothing listens on 9429.
- **Without a log server** the rest is off: with `fleet_log_servers: []` the role says so and changes nothing. After you take the servers away, the units stop and what still waits stays on the disk.
- `fleet_log_servers` has one or two addresses such as `http://192.0.2.10:9427`. `fleet_log_write_token_file` is a file on the machine with the token that may only send. The role copies it to `/etc/vlagent/token`,
  and a later run without the file keeps the copy. The token is in no unit and in no argument.
- **It asks every server before it changes anything,** with the token and without a line. One that refuses stops the role, because `vlagent` throws away what is answered with 400 or 404. One that is silent is
  allowed when the other answers, or when the machine sent its logs before.
- **The buffer** of each server is 512 MiB, 1 GiB or 2 GiB: the largest that is at most 5% of the disk, and 512 MiB is the least that `vlagent` can do. When it is full, the oldest lines go, so a later run never makes it smaller.
- `vlagent` is one program with a checksum for the archive and one for the program, as the user `vlagent`, with at most 512 MB of memory. The receivers that come with the package `systemd-journal-remote` are off.
- `systemd-journal-upload` is started again every 5 seconds for ever. Left alone, systemd waits longer each time and can give up.
- A second run changes nothing. Tested on Ubuntu 24.04 and Debian 13.

### fleet-logs

`/usr/local/sbin/fleet-logs` is run by the units and keeps its state in `/var/lib/fleet/logs/state.json`. It is for these cases:

| Case | What happens without it | What `fleet-logs` does |
|---|---|---|
| The order of the servers changes, or one is added or taken away | It deletes each folder of waiting lines whose position and address are not both in its list | `prepare` gives each folder the new position of its address before `vlagent` starts. When that fails `vlagent` does not start, and systemd tries again every 5 seconds: the journal keeps the lines |
| A server gets another address | It deletes what waited for the old one | `prepare` sets the upload of the journal back to where the server at the old address had everything. That counts for each address that comes when another one goes |
| It is killed, or the machine loses power | What it held in memory is gone. That is what came in the last seconds, and **the blocks that it was sending. While a server is away it holds the same blocks until the server is back, so they can be hours old** | `prepare` sets the upload of the journal back to where each server has everything for sure. Lines after that arrive twice, and a log server keeps both |
| The buffer is full, or a server refuses a block | It counts them until its next start | `look` adds them up, and the check `services_vlagent` tells the owner |
| A log server loses power | It believes that the server has what it took in its last seconds. When both lose power together, those lines are on neither | After a server was away, `sign` sends the journal again from two minutes before the last look at which all was well until the look that saw the outage. When `vlagent` tried the server once more after the last look at which it was away, which is usual, `sign` takes that for a second outage, and the part goes on until the look after the server came back: the whole outage. Once more when `vlagent` ended before the next look |
| The journal deletes lines that were not sent, while `vlagent` or the upload is stopped | The upload goes on with the next line that is there | `check` runs before the upload starts. Each line of the journal has a number, and a number that is missing is a loss |
| `systemd-journal-upload` cannot save its place on a full disk | It ends, starts again after 5 seconds and sends everything since the last place once more, for as long as the disk is full | The place is in memory, under `/run`. `keep` copies it to the disk every 5 minutes and when the upload ends, over the old copy, which needs no space. `check` puts it back after a start of the machine. A damaged place gives way to the copy. When both are damaged, the whole journal is sent again and the owner is told that lines may be missing. Root follows no link in that folder, because it belongs to the user of the upload. Lines can still arrive many times then, because `vlagent` itself ends on a full disk (`KNOWN_ISSUES.md` 525) |
| The disk was full, and has space again | journald goes on in memory, where only some minutes of lines have room, until it starts again. Measured: after an hour the journal had nothing older than 12 minutes | `look` tells journald to go back to the disk, when that has 200 MB more than what is in memory. With less, journald would copy a part, go back to memory, and repeat that at every look. The lines that it copies can arrive twice |
| The clock of the machine is wrong | The log servers throw away lines from later than tomorrow (UTC) or older than 30 days, and say so to nobody | `look` compares the clock with the time in the answers of the log servers. A difference of more than an hour is told |

- **`vlagent` has to start on a full disk too.** journald then keeps new lines only in memory, where noise pushes them out, and `vlagent` can still send them. So the sign of an orderly end is a file that each start deletes, which needs no space. Only with another list of servers does it wait for space, because what waits could be deleted. When the disk has no byte left `vlagent` itself ends in a panic, and journald cannot store lines. The file `disk-has-room` is then deleted, and a look that could not save is repeated every 30 seconds, so the loss is reported soon after there is space.
- When the journal has already deleted lines that should be sent again, `journal_gap_at` is set, and the check `services_journal_upload` tells the owner.
- **Up to where a server has everything** is worked out every 5 minutes. When nothing waits and no block had to be tried again since the look before, everything arrived that had been uploaded at that look.
- `sign` writes the line "This machine sends its logs" every 5 minutes, as `fleet-log-sign`. `logSignText` in `src/shared/logs.ts` has the same text.
- `look` also runs each time that `vlagent` stops in order, or its counters would be lost.

### install.sh --logs

Fleet never changes its own machine, so the installer does it: `./bootstrap/install.sh --logs root@<address>`. `remote/logs.sh ask` runs `log-delivery` of "The database command" in `docs/architecture.md` in the container of Fleet,
and prints only the addresses. It takes nothing but `http://100.64.0.0/10:9427`, so Fleet can name no other address. After a yes, `remote/logs.sh save` asks again, compares the addresses with those that were shown, and writes `fleet_log_servers` and
`fleet_log_write_token_file` into `/etc/fleet/bootstrap.yml` and the token to `/etc/fleet/log-write-token`. Later runs need no option. The token is nowhere on the machine before the yes.

## Role: log_server

Makes a machine a log server: it takes the logs of all machines and keeps them. Runs only with `fleet_log_server_token_file`, or when the machine is one already. Otherwise it says so and does nothing. Fleet runs it in the job
`deploy_log_server`. It is before `logs` in `machine.yml`, because a log machine sends its own logs to itself too.

| Unit, and the user of the same name | Program | Listens on |
|---|---|---|
| `fleet-log-store` | VictoriaLogs. The logs are in `/var/lib/fleet-log-store` | A socket for itself, behind `127.0.0.1:9428`, with a password that only root, the store and its two neighbours know |
| `fleet-log-gateway` | `vmauth`, which lets each token do only its own work | A socket for itself, behind port 9427 of the tailnet address. What it says about itself is on another socket, for root |
| `fleet-log-syslog` | `vlagent`, which takes syslog and hands it to the store | Port 5514 of the tailnet address |

**Without Fleet,** on both log machines with the same tokens:

```
(umask 077; printf 'read %s\nwrite %s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > log-tokens)   # once, on your workstation
ssh -p 5822 <user>@<log machine> "sudo sh -c 'umask 077; cat > /root/log-tokens'" < log-tokens
```

Then put `fleet_log_server_token_file: /root/log-tokens` into `/etc/fleet/bootstrap.yml` on the machine and run `install.sh` again, or only this role with its tag. The role copies the tokens, so delete `/root/log-tokens` afterwards. On each
machine that sends, `fleet_log_write_token_file` needs the second token alone. Delete `log-tokens` when all have it.

- **No token passes through Ansible.** `log-server-access.py` reads the file on the machine, writes `/etc/fleet/log-server/auth.yml` for the gateway, and makes the password of the store. Both files are for root, and systemd hands
  each unit its own (`LoadCredential`). A run without the file keeps the tokens.
- **The role ends with a proof:** each token does its own work and is refused for the other, and nothing answers without one, also not `/metrics`, `/flags` and `/debug/pprof/`.
- **Syslog has a reader of its own,** because a line without an end fills the memory of whoever reads it. It may use 128 MB. When it ends, it is back after a second, and the store goes on. What the store does not take waits in
  `/var/lib/fleet-log-syslog`, up to 512 MB.
- **systemd holds the ports 9427 and 9428 all the time** (`fleet-log-gateway-port.socket`, `fleet-log-store-port.socket`), and passes what comes to the sockets of the programs. Otherwise any user of the machine could take a port while its
  program is stopped, and would get the tokens of all machines. They are free only while a socket itself restarts, which happens after a new tailnet address or a changed unit. When the restart fails then, another program has
  the port and may be getting tokens: the role says which one in its next run, before it writes anything. Port 5514 is not held: behind another program VictoriaLogs would not see which address a line came from. See `KNOWN_ISSUES.md` 543.
- **Only the tailnet address, always.** Port 9427 is bound to it from the start of the machine, and nobody can reach it before Tailscale has the address (`FreeBind`). The reader of syslog ends when the address is missing, and systemd
  starts it again every second. So the order of Tailscale does not matter, and no setting of the kernel is needed. After a new address on the tailnet, run the role again.
- **Each unit refuses every address but those of the tailnet and the machine itself** (`IPAddressDeny`), the store also those of the tailnet. So a container of the machine gets no answer, also with a rule of the owner in UFW or with UFW turned off.
- **The limit of the disk** is worked out once: 70% for logs, and no more logs when less than 5% or 1 GB is free. A later run keeps it unless the size of the disk changed by more than 5%.
- **The limit does not hold within the two newest days,** which VictoriaLogs never deletes. They can grow until only 5% of the disk is free. Then it takes no more lines, and the machines keep them.
- **Lines from the future cannot stop it** (`-futureRetention=1d`). When the disk limit is reached, VictoriaLogs deletes every day but the two newest. A deleted day takes no lines any more until the store restarts: it drops them, answers 200, and only its journal says "inactive per-day partition". Its default takes lines up to 2 days
  ahead, so two days after today could exist, and then today was deleted. With `1d`, the least that it can do, only tomorrow can exist and today is always one of the two newest. Lines of later days are dropped and counted (`vl_rows_dropped_total{reason="too_big_timestamp"}`).
- `fleet-log-days.timer` looks each hour, and 2 minutes after a start, for days later than tomorrow. They can be there when the clock of the log machine itself was ahead. It restarts the store, which deletes such days at each start. While the clock is not synchronized it changes nothing, because with a clock that is behind every day looks like one from the future.
- **Syslog gets the time of its arrival,** and the time that the sender wrote stays in the field `timestamp`. The time of lines on port 9427 cannot be corrected on the way: the gateway sees only the request, and the path `/insert/native` of the store takes no setting for the time.
- The store may use half of the memory, and 512 MB on a machine with less than 1 GB.
- The units may do little else: no rights of root, no other files, and only the calls to the kernel that services need. **The store also needs `mincore`.** Without it the kernel ended it at the first line, and a proof that sends no line did not see that.
- A second run changes nothing. Tested on Ubuntu 24.04 and Debian 13.

## Roles: firewall_rules, remove_access

One change that Fleet asks for in a single run. Both have the tag `never`, stop on the machine that Ansible runs on, and send a Python program that first makes a plan. In a preview (`--check`) they say the plan and end. A second run finds nothing to do.

**`firewall_rules`** adds `fleet_firewall_owner_rules` with the comment `fleet owner`, and removes `fleet_firewall_rules_to_remove`, which are given as `fleet-audit` writes them. The role `firewall` removes only rules whose comment is exactly `fleet`, so a new setup leaves the owner's.

- It refuses to remove a rule of Fleet or the one that lets the tailnet in.
- **It judges the rules as they would be after the change,** not only what is added: for each address family and each SSH port it goes through them in their order, as UFW does. It refuses when an address outside the tailnet and the home network would reach SSH that could not before, on a machine whose public SSH is closed, and when a part of the tailnet would lose SSH.
  So it also refuses to remove a rule that refuses and that a wide rule stands behind, and it names the wide one. Ranges, rules without a port, sources, single addresses and rules of applications count. After it has changed the rules it judges those that are there, and stops before the confirmation when they are not right.
- With `fleet_hosting: home` it also refuses to keep the home network from SSH. One address in it can be refused.
- All rules of one application of UFW go together, because `ufw delete` takes them together. An edit that changes nothing does nothing.
- A rule that refuses is put in front, because the first one that fits decides.
- On a machine whose public SSH is closed it lets `fleet-audit` try what its commands and the undo would load, and refuses when somebody could reach SSH then who cannot now, or when that cannot be read. This counts for all files of UFW. The refusal names the line and the file. So a rule that lets SSH in and is only in the files cannot be removed by the role either, because the undo would load it: take it out of the file by hand.
- `apply` looks, and runs the commands, in one process. It compares the checksums of all files of UFW before and after each command, and stops when somebody else has changed one.
- After the change it asks `fleet-audit` again. When something new lets SSH in, or a step fails after the rules were touched, it runs the undo at once, looks once more and fails. When nothing was touched yet, it disarms the undo instead, because an undo loads the files of UFW.
- An edit takes the old rule away first, so the rules in between must not open SSH either.
- While IPv6 is off in UFW, the rules for it do not count, because UFW neither reads nor loads them.
- `fleet-rollback` is armed under the name `firewall_rules` and confirmed only after a new connection.
- **Do not name a variable of it `firewall_rules`, `firewall_rules_web` or `firewall_rules_tailnet`.** The role `firewall` has these in its `vars/`, and they hold for the whole play.

**`remove_access`** takes away what `fleet_access_to_remove` names, and deletes nothing:

| Kind | What happens | Refused |
|---|---|---|
| `user` | Locked, expired, shell `nologin`, out of all other groups. After the confirmation its programs end, except when it has the number of root or of the admin user, which the preview says. A service that runs as this user is only named | `root`, the admin user, a user from a directory |
| `key` | The lines with this key leave the file | A key with which Fleet or the owner log in as the admin user, and there the one with the comment `dokploy` |
| `container` | Stopped, and its restart policy is `no` | Swarm services, what Dokploy manages, one started with `--rm`. A `dokploy-traefik` that was not started from the official image `traefik` is not Dokploy's, so it is stopped. It keeps its name, and a note says to rename it before Dokploy's own can start |
| `ssh_server` | An SSH server other than the machine's own is stopped and disabled. One that a user or a schedule started ends, and its port has to be closed then | The port of Fleet, the units of the machine's own server and `tailscaled`, a server in a container, and every program that only leads to an SSH server, such as `docker-proxy` or nginx |

- **`fleet-rollback` knows nothing of users and keys, so `/usr/local/sbin/fleet-remove-access` has an undo of its own.** `apply` saves what was there and starts a timer before it changes anything, `confirm` moves that file to `/var/lib/fleet/removed-access`, and without it the timer puts everything back.
  The timer is enabled, so it goes on after a restart, and asks every 15 seconds, because a reload of systemd starts the time of a timer again. The earlier of two clocks counts.
- **The undo needs no space.** `arm` writes everything that the undo will need before the change, with real data and not only a length: `.authorized_keys.fleet-undo` beside the file of keys, the four files of accounts in `/etc/fleet-access-undo`, and 8 MB in the folder of its state, which it frees before it starts a container or a server again. When there is no space for that, nothing is changed.
  The undo of a user writes the files of accounts itself, under the lock that `usermod` uses, because `usermod` needs space for new files. `confirm` and `undo` take the reserve away.
- A second change is refused while one waits. **An undo that fails is tried for 10 minutes and then given up,** or it would stop every later change: `last_problem` in `status` says why, and the job tells the owner. For a user, for the keys of the admin user, and when the disk is full, it never gives up.
  While it is still being tried, `undo_problem` in `status` has the reason of the last try. It is kept in `/run`, which a full disk does not touch.
- The file of keys belongs to a user who can put a link in its place, so it is opened without following links and replaced below a folder that is held open. `plan` resolves the path once and saves it. No later step resolves it again: a link that the user makes meanwhile would lead root into another file. A link that is there at the plan is followed only to a file of the same user, and the change names that file. `plan` runs again just before the change, so a link that was made after the preview gives another text and stops it.
- By hand: `fleet-remove-access status`, and `fleet-remove-access undo --now` while it is armed. After the confirmation the folder above has what it was before, readable by root only. For a user that includes the shell and the groups, not the password: `sudo usermod --unlock --expiredate '' --shell /bin/bash --groups sudo <user>`.

## Role: docker

Files: [`bootstrap/roles/docker/`](../bootstrap/roles/docker/). Stops on a Proxmox node. Existing settings in
`/etc/docker/daemon.json` are kept, except the ones Fleet sets.

- **`firewall-backend: iptables` must stay.** `DOCKER-USER` exists only with that backend. Docker also has an
  nftables backend, which ignores the chain, and every published port would be public. iptables is the
  default today. Naming it stops a later release from changing it unnoticed.
- Settings are written before the package is installed, because the package starts Docker by itself.
- **Docker is restarted inside the role, when it started before its settings file was written.** It was a handler
  first. Handlers run at the end of the play, so a new Fleet host restarted Dokploy and Fleet after both had been
  checked, and a run that was cut off never loaded the settings.
- Versions are pinned with apt preferences instead of in the install task, for Tailscale too. This also keeps
  `apt upgrade` on them, and a machine with a newer version is left alone instead of failing.

## Role: dokploy_panel

Installs the Dokploy panel on the Fleet host and publishes it on the tailnet, on `fleet_dokploy_panel_serve_port` of the machine's
own name. Needs `tailscale`, `firewall` and `docker` to have run.

### Why Dokploy's install script is not used

[`tasks/install.yml`](../bootstrap/roles/dokploy_panel/tasks/install.yml) does the same steps as the script for
v0.32.1, each only if its result is missing. Running the script with a fixed checksum was the first plan. It has
problems that cannot be worked around from outside:

- It starts with `docker swarm leave --force`. If Dokploy is stopped, a second run destroys the installation.
- Its address always serves the newest script, so a fixed checksum stops every installation on the day Dokploy edits
  it. It changed three times in December 2026.
- It pins PostgreSQL and Traefik by tag only, and prints a token that lets machines join the Swarm.
- It starts Traefik 4 seconds after Dokploy. If Dokploy has not written `traefik.yml` by then, Docker creates a folder
  with that name, and Traefik never starts. The role waits for the file.
- It ends with success even when a service could not be created.

The price is that a new Dokploy version may need new steps.

### Changing the Dokploy version

1. Compare `install.sh` in `Dokploy/website` (`apps/website/public/install.sh`) with the one the role follows: commit
   `217c82ce9133deaa1d2ec7393c5953fb02fd1e12`, SHA-256
   `03f7cfb2e445f474b22add2df3564cb2f177d4f01fcec1a3a9575b679c803a3a`. Carry over what changed, and update
   this line.
2. Take the Traefik version from `traefik-setup.ts` and the tool versions from `server-setup.ts`, both in
   `packages/server/src/setup/` of `Dokploy/dokploy` at the new tag.
3. Update the tags and digests in [`vars/main.yml`](../bootstrap/roles/dokploy_panel/vars/main.yml) and the tools in
   [`dokploy_remote`](../bootstrap/roles/dokploy_remote/vars/main.yml). The digest is the one of the whole image
   index, not of one processor type.
4. Repeat the tests in `docs/testing.md` on rebuilt machines.

### What the role refuses, and what it leaves alone

- **No firewall, no panel.** It checks UFW, the loaded `DOCKER-USER` rules for IPv4 and IPv6, and the saved copies in
  UFW's files. All are needed: IPv6 traffic for a published port reaches Docker's proxy program, where UFW decides,
  and unsaved rules are gone after a restart. The check accepts exactly two shapes of drop rule: for all forwarded
  container ports (`--ctstate DNAT`, what the `firewall` role writes), or for the public network interface. If the
  `firewall` role changes the shape, change `dokploy_panel_drop_rule` too, or no panel can be installed.
- **An old database without its Swarm.** The database password and the encryption secret live in the Swarm. New ones
  would not fit the old data, so it stops. See `docs/operations.md`.
- **A stopped Dokploy** (0 replicas) stays stopped. **Another version** stays as it is. Both give a note.
- A missing service or Traefik container is created again, with the existing secrets and data.

The pinned Traefik image also gets its plain tag, because Dokploy recreates the container by tag when its settings
change and then uses the local image.

## Role: fleet_app

Runs the real app. The role writes the settings and installs the updater, and the updater installs Fleet, so the first
installation and an update with the button use the same code and the same checks.

| On the machine | What | Who writes it |
|---|---|---|
| `/usr/local/sbin/fleet` | The updater and the `fleet` command. Python without packages | The role |
| `fleet-updater.path`, `.service` | Start the updater when the app asks for a version, and at boot | The role |
| `fleet-reserve.service` | Frees the reserve before Docker starts, when the disk is full | The role |
| `/etc/fleet/updater.json` | Repository, addresses, name of the images, and the version of the setup | The role |
| `/etc/fleet/private/secret-key.env` | A second copy of `FLEET_SECRET_KEY`, and nothing else | The role |
| `/opt/fleet/bin/cosign` | Checks signatures. Pinned with a checksum | The role |
| `/opt/fleet/settings.env` | Owner login, timezone, address of the list of releases, what the registration of the Fleet host starts with, and the secrets below | The role |
| `/opt/fleet/compose.yaml`, `.env`, `releases/` | What runs now, from the signed release | The updater |
| `/var/lib/fleet/updater/state.json` | Installed version, the one from before, and a change that is not finished | The updater |
| `/var/lib/fleet/updater/reserve` | 256 MB that are kept for a full disk | The updater |

Folders in `/var/lib/fleet/app`, which only root can open, and what the containers see:

| Folder | In the containers | Holds |
|---|---|---|
| `data` | `/data` | Database and backups. Owned by user 1000 |
| `request` | `/host/request` | `version` and `pulse-backup`, the only two requests that the machine accepts. Owned by user 1000 |
| `status` | `/host/status`, read-only | `installed.json` and `update.json`, for the page. Also `dokploy.json`, and with Pulse `pulse.json` and `pulse-backups.json`: see "Role: tailnet_services" |

- The volume `fleet-web-socket` is the folder `/socket` of both containers, in memory, for at most 16 files. The worker asks the web app there whether it works. It holds no data and needs no setting: `docker compose` makes it.
- **Changed options of a volume need a new name in `compose.yaml`.** Docker keeps a volume that exists as it is, and `docker compose up` ends without an error. The update button runs no role that could remove it. The old one stays, empty, and `sudo docker volume rm <name>` removes it.
- Fleet listens on `127.0.0.1:8700` only. Its networks `fleet-private` (`web`) and `fleet-worker` (`worker`) must never get
  another member. See `docs/security.md` for why.
- **Its DNS is `100.100.100.100` first, then the resolver that the machine uses itself** (`FLEET_MACHINE_RESOLVER` in
  `settings.env`). On a machine with `systemd-resolved`, Tailscale's resolver answers public names only when the tailnet has a
  global nameserver, and without one it says SERVFAIL. Without `systemd-resolved` it passes them on to the machine's old
  resolver. On DigitalOcean, Hetzner, AWS, Google Cloud and Azure it hides this by asking the provider's resolver, so tests
  there cannot find the fault. The order counts: Docker asks one after the other and goes on only after no answer, SERVFAIL or REFUSED. "No such name" from Tailscale is final, so nobody else answers for a tailnet name while Tailscale runs.
- The update button does not write `settings.env`. Until the role has run again, `compose.yaml` names `100.100.100.100` twice, which
  is the same as before.
- The role checks from inside the container that a tailnet name and a public name resolve, so MagicDNS must be on. A machine that has
  no resolver with an IPv4 address outside itself, such as only `127.0.0.1`, needs a global nameserver in the tailnet.
- **The role installs an older version only with `fleet_allow_downgrade`.** `bootstrap/VERSION` names the release that belongs to
  this clone, and `fleet_version` overrides it. An older clone stops the role at its first tasks: see "An older clone".
  A `fleet_version` older than what runs does not stop it. The role then keeps what runs and only uses changed settings: it adds
  `--keep-newer`, without which `fleet install` refuses an older version.
- **`fleet_allow_downgrade` is for one run.** `install.sh --allow-downgrade` sets it, and for a playbook
  `-e fleet_allow_downgrade=true` does. In `/etc/fleet/bootstrap.yml` it would turn the role's check off for good, and a
  `fleet_version` there would undo every update made with the button.
- **The owner's login** is `fleet_owner_login`, else what an earlier run saved, else the Tailscale user of the machine. A
  tagged machine has no user, so the role then stops and asks for the setting. It looks at the tags, because Tailscale gives the
  name of such a machine as its login (seen with 1.106.6), and in the releases of Fleet up to 0.1.3 the role took that for the owner. `install.sh --owner-login` also counts on a
  machine that has its answers: it replaces an empty `fleet_owner_login` and says so. When another one is saved, the run stops
  before it changes anything and names both, and with `--lockdown` the option is refused. A setup that already runs goes on without it, with a warning.
  The other options for answers are used on a new machine only.
- **While a setup runs, the same command only follows it.** `warn_about_unused_options` then names every option that has no effect: those
  that a next run takes, such as `--tailscale-auth-key`, and the answers that are saved already with another value.
- **`FLEET_SECRET_KEY` is made once** and read back on every later run, by `tasks/secret_key.yml`. It locks Fleet's SSH keys, and with another
  one they cannot be opened any more. It is in `settings.env` and in `/etc/fleet/private/secret-key.env`, because the template of 0.1.4 and older writes
  `settings.env` without it. The role takes it from either file and writes both. When they differ, or one is damaged, it stops before it
  writes a setting, and the owner chooses. A line that it cannot read, such as one with a space before it, counts as damaged and never as missing. Only when neither has a key it makes one.
  The second file is in `/etc/fleet`, because the older role leaves it alone there, and outside the data folder, which has what the key opens.
  Its folder is closed, because Ansible makes a new file readable for everybody for a moment before it sets the mode.
  The app, the updater, `fleet backup` and `fleet restore` never read it.
- `fleet_admin_ssh_keys`, `fleet_tailscale_client_id` and `fleet_tailscale_client_secret` are passed on, for setting up
  other machines. The Tailscale client is optional: one that is entered in Fleet comes first. Tasks that handle these are `no_log`.
- `fleet_repository` comes from the `origin` of the clone that runs `install.sh`. A value in `/etc/fleet/bootstrap.yml`
  wins.
- **For tests only:** `fleet_releases_address`, `fleet_release_list_address`, `fleet_image_name` and
  `fleet_release_public_key` point to other releases, signed with a key. With a key set, the real signer is not accepted.

### A full disk

What the owner sees is in `docs/operations.md`. This is why the updater does what it does:

- **Room is checked before Fleet is stopped** (`check_room`): 200 MB, three times the database, what the reserve still
  misses, and for a download the size of the installed images. The numbers are constants at the top of `files/fleet`.
- **Docker waits a minute for the worker to end** (`stop_grace_period` in `files/compose.yaml`), because a setup of TrueNAS that is
  cut off takes its key back first. The updater gives `docker compose stop` no limit of its own, which would win over that.
- **Docker needs space to start and stop a container.** Without any, it forgets its containers when it starts, and none
  runs. So the updater keeps a file of 256 MB, and when the disk is full takes 64 MB from it: before Docker starts, and before an undo.
  Other containers can use that up within seconds, so the rest is for the next starts.
  It makes the file again as far as that leaves room for a backup and 20 MB for the app, and not while an undo waits.
- **Only root can use what the file frees,** when root filled the disk. Fleet's own user cannot, so the app does not count on it.
- **Docker's list of containers can be wrong after a full disk.** It could not save that a container stopped, still lists it
  as running, and `docker compose up` then starts nothing, also when there is space again. So the containers are also looked up by name:
  see "Containers that are left over".
- **A result that cannot be saved** waits in `/run/fleet-unsaved-report.json`. A restart of the machine loses it.
- **An undo that is tried again** restores and saves the data once: `isDataBack` and `isDataSaved` in `state.json`. `wasUsed` says that
  Fleet worked since the change was cut off. Its data is then never replaced without a copy, unless the owner chooses a
  backup with `fleet restore` after a copy failed for another reason than a full disk.
- **Exit code 75** means that something waits for space, or that an undo is not finished. `fleet-updater.service` then starts again after
  30 seconds. After exit code 1, an ordinary refusal, it does not.

### Containers that are left over

- **Compose does not repair its own interrupted work.** To replace a container it makes `<12 hex digits>_fleet-web-1`, removes the old one
  and renames the new one. Cut off in between, the next `docker compose up` removes the new one and does **not** start the old one, and
  ends with 0. After a power failure Docker can also keep the old one as `dead`, which no `up` and no restart gets rid of.
- **So the updater never leaves the repair to Compose.** Before `up` it removes, by ID, every container of the project that does not run, has
  another name than `fleet-<service>-1`, or is missing in Docker's list (`list_unusable_containers`). An undo stops Fleet and removes all of
  them, so that nothing uses the database while it is replaced. This loses only the log of the removed container. **Never keep data in a
  container of Fleet**, or make the file system of one writable. Containers of a running backup or restore, and those without the label
  of the project, are not touched. One that fails and is started again by Docker is left alone, because its log has the reason.
- **After `up` it checks that both services were started.** Until then `switching` stays in `state.json`, so the undo can be repeated.
  When both run and Fleet is not healthy, `switching` is cleared: another try would do the same, and it would block every other change.
- **An undo that failed is tried 3 times** (`UNDO_ATTEMPTS`, counted as `failures` in `state.json`), then at each start of the machine or
  of the service. A full disk is waited for without an end. An updater that is killed starts again each time, and this is not counted.
- **`runningFiles` in `state.json`** are the settings files that were there after the cut. If its data cannot be saved, they are
  put back and Fleet goes on, when it was seen working. They are noted before the undo writes the old ones, because a second try could not read them any more.
- **The service also starts a Fleet that is stopped without a change to undo,** such as after `install.sh` was killed while it used other
  settings. It cannot tell this from a Fleet that somebody stopped on purpose.

### What the registration of the Fleet host knows

The role passes on what it knows about the Fleet host, for the form at `/machines/fleet-host`:

| Setting of `web` | From |
|---|---|
| `FLEET_CENTRAL_NAME`, `FLEET_CENTRAL_LOCATION` | `fleet_name`, `fleet_location` |
| `FLEET_BASE_DOMAIN`, `FLEET_ADMIN_USER` | `fleet_base_domain`, `fleet_admin_user` |
| `FLEET_TIMEZONE` | `fleet_timezone` |
| `FLEET_AUDIT_DIRECTORY` | `/var/lib/fleet/audit`, mounted read-only. The specs and addresses come from there. `worker` has it too |

The role creates the group `fleet-audit` and that folder when the `audit` role has not done it yet, and gives the container
the number of the group. The first result of `fleet-audit` appears a few minutes later.

### install.sh --build

Builds both images on the VPS and installs them without a signature, for testing changes that are not released. It
copies the **whole last commit** to `/opt/fleet-bootstrap/app-source`. Normal runs never read that folder, so `bootstrap/`
still uses nothing from outside itself.

- Uncommitted changes are not used.
- The clone's `origin` must still be on GitHub, or `fleet_repository` be set, because Fleet looks there for later releases.
- The same source gives the same images, so a second run changes nothing.
- It wins over a saved `fleet_build: false`: see "Options for one run". A saved `true` builds from the source of the last `--build`.
- There is no Go back. A backup is still made first.
- The next release with a higher number replaces the build. For the same number, run `--build` again.

### Publishing on the tailnet

[`publish.yml`](../bootstrap/roles/fleet_app/tasks/publish.yml) publishes Fleet, the panel and Pulse, and is included by
`dokploy_panel` and `tailnet_services`.

| Default port on the machine's own name | What | Variable |
|---|---|---|
| 8443 | Fleet | `fleet_app_serve_port` |
| 8444 | Dokploy panel | `fleet_dokploy_panel_serve_port` |
| 8445 | Pulse | `fleet_pulse_serve_port` |

- **After a change of the port, the old one is closed.** The role stops publishing the same local address on every other port of
  the machine's own name. So a second port that an owner opens by hand for Fleet or the panel does not last. One that also has
  other paths is left alone.
- 443 is not used, because Serve would take it from Traefik.
- `tailscale serve --https` waits forever while HTTPS is off for the tailnet. The role looks at `CertDomains` first,
  uses HTTP if it is empty, and warns. After HTTPS is turned on, run the role again: it replaces HTTP with HTTPS on
  the same port. The command also has a limit of 30 seconds.
- **Without a certificate the address does not open, and the setup still ends without an error.** Let's Encrypt has two limits that matter here, 5 for one name and 50 for the whole tailnet, and only the message tells them apart. `read_certificate_limit` in `install.sh` reads it from the
  journal of `tailscaled`, from the last refusal. Each refusal has a time of its own ("retry after"), so a later run can name a later one, and the message says so. `tailscaled` asks again every hour and at each request (`certRefreshInterval` in its source), so another run would add nothing. HTTP is not published in its place: see decision 821.
- The HTTPS path is tested on a real tailnet with certificates on, and so is the switch from HTTP to HTTPS on a second run.

## Role: dokploy_remote

Prepares a machine that Dokploy will manage. Without `fleet_dokploy_public_key` it prints a note and does nothing.
It does not register the machine. The step `dokploy` of Fleet does, see "Dokploy" in `docs/architecture.md`.

- **Leaves the machine alone when port 80 or 443 is taken** by something other than `dokploy-traefik`, and names it in a note that begins with `Skipped:`. Dokploy's setup would not notice, and its Traefik would not start.
- Adds the key to the admin user, on one line only, because each line would be another login. **Changing the key does
  not remove the old one.** Take it out of `authorized_keys` by hand.
- Starts the Swarm on `127.0.0.1`. Dokploy's setup would announce the public address, and leaves a running Swarm alone.
- Installs Nixpacks, Railpack, `pack` and rclone from their releases, with checksums. Dokploy's setup would run
  scripts from three websites in a root shell, and check nothing it downloads. It skips tools it finds.
- Tags the pinned Traefik image, as `dokploy_panel` does.
- **Not pinned:** `dokploy/agent:latest`, Dokploy's monitoring service. Dokploy always pulls the newest one first.
- `swarm.yml` and `traefik-image.yml` are shared and live in `dokploy_panel`.

## Role: audit

Installs [`/usr/local/sbin/fleet-audit`](../bootstrap/roles/audit/files/fleet-audit), one Python file that uses only
the standard library. It prints facts as JSON and judges nothing: what is expected, and how bad a difference is, is
Fleet's job. It must run as root, because half of the answers would silently be missing otherwise.

Exit code 0 means that the audit ran, whatever it found. 2 is a wrong option or a user other than root, and anything
else a failure of the script itself. `--section <name>` runs one area. The app uses it for `proxmox`, every 5 minutes on each node, and for `ssh` and `firewall`, every hour on each machine except the Fleet host, whose timer runs everything.
`--skip <name>` leaves an area out and can be repeated. `--ufw-ipv6` and `--ufw-commands` are for the roles: they say what would be open with IPv6 turned on in UFW and after these commands, which are a list of lists as JSON in Base64. These print one line, `closed`, `open <rule>` or `unknown <why>`, and all use the same comparison:

| Option | Says | Asked by |
|---|---|---|
| `--ssh-now` | Whether the loaded rules let the internet in. `closed, but let in from <network>` or `over <network card>` names everybody else | The undo |
| `--ssh-since <folder>` | Whether they let somebody in who could not get in by the rules in the files `ipv4` and `ipv6` there | `fleet-rollback load` |
| `--ssh-after-load` | Whether a load of the files of UFW would let somebody in who cannot get in now, without the two scripts of UFW. With `--ufw-commands` also after these | `fleet-rollback load`, the package guard, the update job, the role `base` |
| `--ssh-after-start` | The same for a restart. A script that nobody vouched for and a UFW that does not start count too | Everything of Fleet that restarts a machine |

**What "the internet" means here:** any source, or a public network larger than a /16 (IPv6: a /32), over a network card that has a default route or a public address, or over one that no rule names. A private network is not the internet, also a large one such as `10.0.0.0/8`, but some providers let other customers reach it, so the answer names it.
The options that compare are stricter: there a smaller public network and any card count too, and only private networks and single addresses do not.

 Fleet's own full audits leave out `kernel` and `health`, because tasks of their own read these.

**Only the Fleet host has a timer for it,** which runs the whole audit every hour and saves the result there: see "On the Fleet host". On another machine it runs when Fleet
logs in for a job, for the look at a Proxmox node or for the tasks `full_check` every 6 hours and `quick_check` every hour, or when a role or a person starts it. Fleet sends its own copy each time and never runs the installed one.

### JSON layout

```
{"schema_version": 1, "script_version": "...", "generated_at": "...Z", "duration_milliseconds": 257,
 "sections": {"<section>": {"<check>": <result>}}}
```

Every result has a `status`:

| Status | Also has | Meaning |
|---|---|---|
| `known` | `value` | The whole answer. It says nothing about whether the answer is good |
| `partial` | `value`, `problems` | Part of it could not be read. Never treat what is missing as absent |
| `unknown` | `reason`, sometimes `detail` | `not installed`, `not running`, `timed out`, `command failed`, `unreadable`, `unexpected output`, `not visible in a container` or `MagicDNS is off` |

New sections and checks can be added freely. Raise `SCHEMA_VERSION` when an existing value changes its meaning or
place, and `SCRIPT_VERSION` on every change.

### What each section reads

| Section | From |
|---|---|
| `system` | Running and configured hostname, name of the system from `/etc/os-release`, kernel and architecture, `systemd-detect-virt`, the timezone from `/etc/localtime`, and the last start from `/proc/stat` |
| `hardware` | `lscpu`, `/proc/meminfo`, `lsblk`, and the size, used and free space of each mounted filesystem. `disk_groups`: `/proc/mdstat`, and `zpool`, `zfs`, `btrfs`, `pvs` and `lvs` when a disk has something for them. `maker`: `/sys/class/dmi/id`, only on a physical machine |
| `network` | `addresses` from `ip`. Scopes: `public`, `private`, `tailnet`, and `reserved` for documentation and test ranges. Loopback, link-local, Docker and temporary addresses are left out. `outgoing`: the address used towards the internet, for each family. `cloud_init`: what the provider calls the addresses that it gave the machine. `interfaces` and `routes` from `ip`. `dns_servers` from `/etc/resolv.conf`, or from `resolvectl` when systemd-resolved is in between |
| `ssh` | `sshd -T`, `Match` blocks, sshd's start options, units, sockets, and the keys of **every** user, also those who cannot log in. An entry with `user: null` is a trusted certificate authority |
| `firewall` | UFW's files, the rules loaded in the kernel, the Docker rules in both, and other firewalls |
| `exposure` | `ss`, and Docker's socket for the ports of containers and Swarm services |
| `software` | `packages`: `dpkg-query`, and `apt-cache policy` for where each one comes from. `versions`: Docker, Tailscale and the Pulse agent, asked from the programs themselves |
| `schedules` | `boot_services` and `timers` from systemd. `cron_jobs`: `/etc/crontab`, `/etc/cron.d`, the crontab of each user, and the scripts in `/etc/cron.hourly` to `cron.monthly` |
| `containers` | Docker's socket: every container, also a stopped one |
| `updates` | `apt-cache policy` with the lists that are there, the log and the stamp of unattended-upgrades, `/run/reboot-required`, the kernels in `/boot`, and `/usr/share/distro-info` |
| `accounts` | `/etc/passwd`, `/etc/shadow` (only whether a password is set), the groups that give root or are named in a sudo rule, and every line of the sudoers files |
| `tailscale` | `tailscale status`, one value of `tailscale debug prefs`, and the ports in `tailscale serve status --json`. `name` has `full_name`, such as `atlas.example-tailnet.ts.net`, without a dot at the end. It is `unknown` while Tailscale is off or MagicDNS is |
| `services` | systemd, apt's settings, the clock, where the journal is. The Pulse agent is found under the name of the unit of the role `pulse_agent`. vlagent and journal upload are `not installed` until a log server exists. `log_delivery` has the log servers that vlagent was last started with, each with what `fleet-logs` counted at its last look, from its state file, and `not installed` without one |
| `proxmox` | `pveversion`, `/etc/pve` and `pvesh`: `node`, `storage` with sizes in bytes, and `guests` with their state, processors, memory, disks, bridges and addresses. `firewall`: the files in `/etc/pve/firewall` and `host.fw` |
| `kernel` | `/proc/self/mountinfo` and `/etc/fstab`, the messages of the kernel of the last 7 days from the journal, the counters of `/sys/devices/system/edac`, the sensors in `/sys/class/hwmon`, the error counters of ext4 in `/sys/fs/ext4`, of `btrfs device stats` and of `zpool status`, and the last start |
| `health` | `smartctl` for each disk, `/proc/mdstat` with `/sys/block/md*/md`, and when `zpool` and `btrfs` say that the data was last verified |
| `recovery` | Checksum, owner and mode of `fleet-restore-ssh` and `fleet-rollback`, whether an undo is armed and how the last one ended, whether the machine is marked as locked down, and the time that `fleet-restore-ssh` goes back to |

How to read some of them:

- **`health` only reads.** It never starts a self-test, a scrub or a repair, and does not wake a disk that sleeps (`--nocheck=standby`). `smartctl --scan` can create the device node of a RAID controller in `/dev`, which `smartmontools` itself does too.
  A disk that does not answer is left after a time limit, also when its process cannot be stopped.
- `health.disks[].state` is `read`, `asleep`, `off` (SMART is switched off on it), `unsupported` (the disk of a virtual machine, or the array of a RAID controller, whose disks have entries of their own) or `unreadable`. What counts is the answer of the disk and not its kind. `health` has the numbers of SATA, SAS and NVMe under the same names, and null for what a disk does not say.
- `health.disks[].health.self_test.last` is not always the newest test. One that failed stays until the same kind or a long one passes, because a short test does not read the whole disk. One that was stopped counts only when there is no other.
- All programs that ask disks have 120 seconds together, so that one broken disk does not cost the whole answer.
- `kernel.log` has one entry for each look at the messages of the kernel, the oldest first. A look reads on after the cursor in `--kernel-after <cursor>`, or after the last look in the file of `--go-on-from <file>`, whose looks it repeats. Without either it begins with the last 7 days.
  - It ends after 30 seconds or 100 kinds of messages. Then `is_behind` is true, and `cursor` is the last message that it read.
  - `lost_since` is set when the journal does not have the position any more. `oldest_at` is where the journal begins, for a look that began anew. It is null when the journal is empty, or when the position is gone and `journalctl` left out a file.
  - `gaps` has the times that cannot be read because the journal is damaged there. The look goes on behind them, at most 10 times. Before that it reads once more, because a message can also have been written just after the end was reached.
  - When `journalctl` fails after some messages, the answer is `partial` and has them.
  - The program only reads the position and prints the new one. It writes nothing. On the Fleet host the service saves the result, as before.
- `health.arrays[].identifier` is the UUID from `mdadm --detail`, and that of a pool in `kernel.filesystem_errors` its GUID. Null when it could not be read, and for other filesystems.
- `messages` in it has one entry for each kind and part, with how often, when first and last, and the last text. `out_of_memory_limit` is a service or container that reached a limit of its own.
- `kernel.mounts` has each place that is mounted from a disk or an image. `is_stopped` means that the filesystem stopped itself after an error. Linux 6.8 of Ubuntu 24.04 does not show that there and 7.0 of Ubuntu 26.04 does, so the message of the kernel is the other sign.
- `kernel.memory_errors` is `not installed` without memory that reports errors (ECC), as on nearly all virtual machines.
- `kernel.boot.stopped_in_order` is false after a crash or a loss of power, and null when the journal has nothing from before the start.
- `kernel.boot.started_by_setup` is true when `install.sh` restarted the machine, on a setup, an update or a lockdown.

- `hardware.processor.threads` counts the processors that are switched on. In a container it is the container's share, while
  `sockets` and `cores` are those of the host. `maximum_megahertz` is null on most virtual machines.
- `hardware.disks` has everything that `lsblk` calls a disk, so also the tiny one on which a provider hands over its settings.
  `rotational` says nothing on a virtual machine. `arrays` has names such as `md0 (raid1)`, `tank (zfs)` and
  `<label or UUID> (btrfs)`. What is inside the disk of a Proxmox guest is left out.
- `hardware.disks[].volumes` has the partitions, or the disk itself when it has none and holds something. An empty list is an empty disk.
  `group` is the `id` of an entry in `disk_groups`, such as `zfs:rpool`. `mount_points` is then empty, because the group has them.
  `encrypted` is LUKS, and `filesystem_type` is what is inside it once it is opened.
- `hardware.disk_groups` has RAID arrays, ZFS pools, LVM volume groups, and Btrfs filesystems over several disks. `expected_members` counts
  those that hold data. `working_members` leaves out one that is gone, failed or
  still being filled. RAID and Btrfs do not name one that is gone, so there are fewer `members`. ZFS says what it `was`, and that name can belong
  to another disk now. `is_running` is false for an array that did not start and a pool that is not imported, and null when nobody knows. `disk` is null for a member that is itself a
  group. A group can be on top of another: a volume of `raid:md0` can have the group `lvm:data`.
- When a program for a group is missing or fails, the check is `partial`. The group is still there, from what `lsblk` says, with null for
  its level and sizes.
- `hardware.filesystems` counts each filesystem once, wherever it is mounted, and a ZFS pool as one. Network storage, memory
  and read-only images are left out. `free_bytes` is without what is kept for root, so used and free can be less than the size.
  `read_only` is true only when it is so everywhere it is mounted. `inodes_total` and `inodes_used` are null for ZFS, Btrfs and FAT, which have no fixed number.
- `hardware.maker` is `not installed` on a virtual machine. What a maker left empty, such as `To Be Filled By O.E.M.`, is null.
- `system.last_start` can differ by a second from one run to the next, because the kernel works it out from the clock.
- `network.interfaces` and `network.routes` leave out loopback and what Docker and Proxmox make for each container and guest. The routes are those of the main table, so not Tailscale's, which has a table of its own.
- `software.packages` has null as `source` for a package that no source offers, such as one installed from a file. The check is `partial`, with every source null, when apt does not answer.
- **`updates.waiting` is as new as the lists.** Nothing is fetched. `updates.lists.refreshed_at` says when they were last refreshed with success. An update is `is_security` when it, or a version between it and the installed one, comes from a security
  source. Packages in `updates.held` are listed too, and so is a security update that a setting of apt keeps away. apt will install neither by itself.
- `updates.paid_plan` counts updates that Ubuntu gives only with Ubuntu Pro. It is `not installed` on Debian.
- `updates.restart` compares the running kernel with the newest one of the same kind in `/boot` too, because Debian does not write `/run/reboot-required` without another package. A kernel pinned on a Proxmox node counts as the wanted one.
- `updates.automatic_run.result` is null when unattended-upgrades never ran, and for a run whose end nobody can find in the log. It is `failed` too when the run ended well but left out a package that asks a question about its settings.
- `updates.release` has the newest release that is out, and for Ubuntu LTS the newest LTS. It is only as good as the package `distro-info-data` on the machine. The end of support is not here: Fleet has it in `data/os-support.json`.
- `schedules.cron_jobs` is `partial` when a line has no time that cron knows or no user, and names the line only by its number, because a password can be in it. The values of variables in a crontab, and what follows a `%`, are never reported. `not installed` is a machine without cron.
- `containers.containers` shows `port` as null for a port that the image names and nobody publishes. A stopped container has the ports that it would ask for. `requested_port` is the number that somebody asked for, and null when Docker chose `port`: no number, 0 or a range.
- Nothing in `software`, `schedules.boot_services`, `schedules.cron_jobs` and `containers` moves by itself, except the `state` of a container and a port that Docker chose. All lists are sorted, or in the order of their file.
  How long a container or service has been running, how much it uses and its start count are left out for that reason, and so are the addresses of containers. `next_run_at` and `last_run_at` of a timer do move.
- `network.outgoing` is null for a family without a way out. The kernel is asked for a route, and nothing is sent.
- `network.cloud_init` has an entry for each address that the provider's data names, such as `anchor-ipv4`. Only names and
  addresses are taken from the file. See "What the provider says about addresses".
- `tailscale.name` can differ from the hostname: Tailscale adds `-1` when the name is taken.
- `scope: any` with address `*` is IPv4 and IPv6 together. `0.0.0.0` and `::` are one family each.
- `proxmox` is there only on a Proxmox node. For a container that runs, the addresses are those in use, read with
  `nsenter` from its network. For a VM that runs with the option for the guest agent, its agent is asked, which is the only question to a guest. Without an answer within 10 seconds, or 60 for all of them,
  and for all others, they are those in its settings, and `complete_families` leaves out each family for which the guest uses DHCP, or all when it has no address there.
- `lan` from the spec is reported as `private`. Only Fleet knows whether a machine is at home.
- `100.64.0.0/10` counts as `tailnet` only on `tailscale0`, because providers use that range too.
- `ufw_loaded` is what the kernel does now, with all of UFW's chains; `ufw_settings` and `ufw_rules` are what UFW would
  load. Compare both.
- `other_files_sha256` covers the UFW files that hold rules without a comment, such as `before.rules`.
- `ssh.listening` has the sockets of every program named `sshd`, `dropbear` or `tinysshd`, and those that systemd holds for a socket unit that starts one of them. **Not recognized:** an SSH server with
  another name, and one in a container. Their ports are under `exposure` like those of any program.
- **`firewall.ssh_openings` also has what the files of UFW would open once they are loaded,** and a UFW that does not start with the machine. Each such entry names the file and the line, and `widens` is true when somebody would then reach SSH who cannot now. On a Proxmox node the only question is whether `pve-firewall.service` starts with it, because that reads its files every 10 seconds.

**What the files of UFW would open.** `fleet-audit` does not read the rules in these files. It lets UFW load a copy of them in a network namespace of its own (`unshare --net`), which has no connection and ends with the program, and reads what the kernel holds then. So every spelling counts that `iptables-restore` takes, and the firewall of the machine is not touched.

1. **What a shell runs or reads comes first,** because nobody can tell what a script does. Each line of `/etc/default/ufw` and `/etc/ufw/ufw.conf` has to be a comment or one known setting of UFW with a plain value. `before.init` and `after.init` may be there without the right to run, as the packages have them, be those of Fleet, of any version, or be known from `sudo fleet-rollback load`. Anything else makes `ssh_openings` `partial`, with the file and the line in `problems`, and every role and the app refuse a change then.
2. It starts from a copy of what is loaded now, and loads the files as UFW does in each of its ways: for a change of one rule, for all files, as an undo does, and at the start of the machine. What a load that was cut off has left to keep SSH closed (`fleet-reload`, `fleet-load`) stays in the copy after a change of one rule or a command of UFW, and is left out as soon as all files were loaded. With `--ufw-commands` it also runs the commands that a role is about to run, and keeps what is loaded and what is in the files after each one.
3. It compares each result with what is loaded now: for every kind of connection that the rules tell apart (source, destination, network card, ports), through the tables `raw`, `mangle`, `nat` and `filter` with all their jumps and redirects. A condition that it does not know, such as a limit or a list of addresses, is tried as true and as false, with the same answer before and after. An address that the machine does not have now counts as one that it can get later, such as with the card of a VPN, unless it is in a network of containers. So a `DNAT` to port 5822 of such an address is refused. When something that decides about it is not the same before and after, such as a rule that sets a mark, both answers count on their own. What it cannot follow, such as `NETMAP`, `TPROXY` or a `DNAT` to a range of addresses with one of this machine in it, makes the whole answer `partial`. `widens` is false for a line that opens nothing new.
4. To name the line, it loads each line alone and looks which one makes the rule.

**When the trial is not complete, the answer is `partial` and names why,** and never "no opening". `ufw-init` leaves out the files for IPv6 without a word when `ip6tables` fails, so each copied file that is not empty ends with an empty chain of its own, and that chain has to be in the kernel afterwards. The same counts for a machine without a network namespace, for `iptables` or `ip6tables`
that does not work in it, for a program that fails, for a table that only `nft` can show, for a list that was cut off, as on a full disk, and for a trial that takes over 60 seconds. The kernel ends all programs of a trial when `fleet-audit` ends, also when it was killed. Its folder `/run/fleet-rehearsal.*` is then removed by the next trial after an hour. With IPv6 turned off in the kernel (`net.ipv6.conf.all.disable_ipv6=1` or `ipv6.disable=1`) the rules for IPv6 are loaded and judged all the same.

The comparison takes at most 20 seconds of the processor, and ends with "too many conditions" after that.

When UFW cannot load its files at all, that is a problem too. Not read: `sysctl.conf` of UFW, kernel modules, tables of nftables that `iptables` does not show, and what other programs load at the start of the machine.

**What loads the files of UFW,** on a machine whose public SSH is closed, and what Fleet does about it:

| What | Who looks first |
|---|---|
| A change of the firewall: the tab Firewall, **Fix it**, a setup, `install.sh`, the roles `firewall`, `firewall_rules`, `sshd`, `lockdown` | **Judged** by the trial before the undo is armed and again right before the commands. Afterwards the loaded rules are compared, and something new is undone |
| An undo | **Judged** when it is armed. It loads what was saved, and looks whether SSH is closed afterwards |
| A restart by Fleet: **Restart**, the restart window, the role `base`, `remote/run.sh` | **Judged** on the machine in the moment before the restart (`--ssh-after-start`). A line that is written in the seconds of the shutdown is loaded |
| `sudo fleet-rollback load` | **Judged** before, and SSH is kept closed until a look afterwards has found it closed, also while the rules from before are put back. Not when a script of the owner empties the tables `mangle` and `raw` itself |
| Packages that `apt` installs: the update job, the nightly updates, `install.sh` and the roles, `apt` typed by hand | **Guarded** by the package guard, as far as a package calls `ufw` by its name, as the package of UFW does. Not when its script calls `/usr/sbin/ufw` or restarts `ufw.service`, or when another setting or an option of `apt` gives another `DPkg::Path` |
| `sudo ufw reload`, `ufw enable` and every other command of `ufw` typed by hand or by another program, such as fail2ban with its action `ufw`, `systemctl restart ufw`, `dpkg` without `apt`, such as `dpkg --configure -a` after an installation was cut off | **Outside.** Ask first: `sudo fleet-audit --ssh-after-load` |
| A restart that Fleet does not do: `sudo reboot`, the panel of the provider, a power failure, a crash | **Outside.** Ask first where you can: `sudo fleet-audit --ssh-after-start` |

Each look is a moment before the load, and root can write a file in between. That time is some hundredths of a second for a command of `ufw`, and about a second for the others. The check "Public SSH is closed" names a line that waits in a file and every rule that is loaded, at the next look at the machine.

**The package guard.** The package of UFW runs `ufw app update all` whenever a package brings a profile to `/etc/ufw/applications.d`. When a rule uses a profile, UFW then loads `user.rules` and `user6.rules`, unless it runs under SSH. `openssh-server` has a profile, so each of its security updates does that, also at night.
`package-guard.yml` of the role `firewall` puts a small `ufw` into `/usr/local/lib/fleet/package-guard`, and `/etc/apt/apt.conf.d/99fleet-package-guard` puts this folder first in the `PATH` that `apt` gives to `dpkg` (`DPkg::Path`). On a machine whose public SSH is closed it asks `fleet-audit --ssh-after-load` what this command would load:

- `closed`: it runs the real `ufw`.
- Anything else: it leaves the command out, says so in the output of `apt` and in the journal (`journalctl -t fleet`), and ends without an error. The packages are installed, and what is loaded stays as it is. A rule with a profile keeps its old ports until the next update.

It holds no state and arms nothing, so it can be killed at any moment, and then nothing was loaded. At most a folder `/run/fleet-rehearsal.*` with copies of the files of UFW stays until the next restart. Fleet need not run for it. `firewall.package_guard` says whether it is in place and whether `apt` uses it, and the check "Package updates cannot open SSH" warns when not. The roles `firewall`, `lockdown`, `firewall_rules`, `automatic_updates` and `base` install it. A machine whose public SSH an older Fleet closed has it after the next run of one of these, and not before. The update job installs nothing on a machine that lacks it when a line waits or nobody can tell, and `remote/run.sh` uses its own copy to repair half installed packages.
- **`ssh.listening` knows an SSH server by its program, by the unit that systemd starts, or by its greeting.** Every other TCP port that the firewall lets others reach is asked for up to 7 seconds, all at once, so a proxy
  such as `sslh` or `systemd-socket-proxyd` on port 443 counts too. Not seen: a server that greets only some clients or only after a knock, one that answers over UDP, a port of a container that Docker forwards past `INPUT`, and a socket that is bound to one network card (`BindToDevice=`), which only the look from outside finds.
- `ssh.at_next_start` has the units that systemd starts with the machine and that run an SSH server, with their ports: services and sockets, found by the program they start, also through a shell, and not by name. Not seen: a script below `/etc/init.d` without a unit of its own, and a program that starts the server itself. The ports of `sshd` come
  from `sshd -T` with the options of the unit, so also from settings that the running server has not loaded.
- `firewall.ssh_openings` lists every loaded rule, of either family, that can let TCP in to a port of SSH from an interface that is not the tailnet's: `family`, `rule`, `source`
  and `ports`. It follows the jumps from `INPUT`, so it sees `before.rules`, `before6.rules` and rules added by hand. A rule with a condition that the program does not know counts as
  an opening. Other tables of nftables are not read for this, because they cannot let in what the `filter` table refuses. It is unknown when `iptables-save` cannot show the table.
- **On a Proxmox node whose own firewall is on, `rule` in `firewall.ssh_openings` is the whole way of a packet,** with `, then ` between the rules. That firewall sends back what it accepts, to an `INPUT` that lets everything in. `source` can be `ipset <name>`,
  because the addresses of a list are not in the rules. `closed_interfaces` names the network cards on which SSH was refused before this rule. With `nftables: 1` in `host.fw` the check is unknown. A node with its firewall off gives `-P INPUT ACCEPT`.
- `proxmox.firewall` is what the files say, which the kernel gets every 10 seconds. `is_on` needs the switch of the cluster, that of the node and the running service. `guests` has every guest of the node: `is_on` also needs a network card with "Firewall" ticked. A rule with the direction `group`
  uses the group in `action`, and the rules of that group have the level `group`. Lists of addresses and aliases are named, and not resolved.
- `docker_rules.used_by_docker` is `false` until Docker has started once. `tailnet_rules_come_first` is `false` when a container
  could use the Tailscale SSH rights of the machine, now or after the next restart: the jump to `fleet-tailnet` is not first, or that chain is empty or
  differs from the file.
- `key_expires_at: null` is a Tailscale key that never expires.
- tailscaled listens on two random ports of the tailnet addresses, which change when it restarts.
- `unit` for a listening program is `container <name>` or `login session` where the real unit has a number that
  changes. The `user` of a program in a container is a number, because the names inside are different.

### The fields of each check

What `value` holds. A **unit** is `running`, `starts_at_boot`, `active_state` and `enabled_state`, as systemd says them. Null means that the machine does not say.

| Check | Fields |
|---|---|
| `system.hostname` | `running`, `configured` |
| `system.operating_system` | `name`, `id`, `version_id` |
| `system.kernel` | `release`, `architecture` |
| `system.virtualization` | `type`, `is_container` |
| `system.timezone`, `system.last_start` | `name`; `started_at` |
| `hardware.processor` | `model`, `maximum_megahertz`, `sockets`, `cores`, `threads` |
| `hardware.memory` | `total_kilobytes`, `swap_kilobytes` |
| `hardware.disks` | List of `name`, `model`, `serial`, `size_bytes`, `rotational`, `transport`, `mount_points`, `arrays`, `volumes`. A volume has `name`, `type_name`, `size_bytes`, `filesystem_type`, `label`, `encrypted`, `group`, `mount_points`. `volumes` is missing when `disk_groups` failed |
| `hardware.disk_groups` | List of `id`, `kind` (`raid`, `zfs`, `btrfs` or `lvm`), `name`, `level`, `expected_members`, `working_members`, `members` (`name`, `disk`, `role`, `is_working`), `is_running`, `size_bytes`, `used_bytes`, `free_bytes`, `mount_points`, `volumes` |
| `hardware.filesystems` | List of `type`, `mount_points`, `read_only`, `size_bytes`, `used_bytes`, `free_bytes`, `options`, `inodes_total`, `inodes_used` |
| `hardware.maker` | `maker`, `model`, `serial`, `bios_version` |
| `network.addresses` | List of `interface`, `family`, `address`, `prefix_length`, `scope` |
| `network.outgoing` | `ipv4`, `ipv6`: an address or null |
| `network.cloud_init` | `cloud`, `addresses` (`address`, `name`) |
| `network.interfaces` | List of `name`, `hardware_address`, `is_up`, `megabits_per_second` |
| `network.routes` | List of `family`, `destination` (a network or `default`), `gateway`, `interface` |
| `network.dns_servers` | List of `address`, `interface` |
| `ssh.settings` | The options in `SSH_SETTINGS` of the program, in the small letters of `sshd -T`, such as `port` (a list of numbers) and `permitrootlogin` |
| `ssh.match_blocks` | List of `file`, `condition`, `settings` |
| `ssh.start` | `command`, `options` |
| `ssh.units` | `service`, `socket`: a unit or null |
| `ssh.listening`, `exposure.listening` | List of `protocol`, `address`, `interface`, `port`, `scope`, `processes` (`program`, `executable`, `user`, `unit`) |
| `ssh.at_next_start` | List of `unit` (its name), `ports` |
| `ssh.authorized_keys` | List of `user`, `path`, `keys` (`type`, `fingerprint`, `comment`, `options`), `invalid_lines` |
| `firewall.ufw_loaded` | `ipv4`, `ipv6`, each with `active`, `policies` (`input`, `forward`, `output`), `rules` |
| `firewall.ufw_settings` | `starts_at_boot`, `logging`, `ipv6`, `default_policies` (`incoming`, `outgoing`, `routed`) |
| `firewall.ufw_rules` | `other_files_sha256`, and `rules` with `family`, `action`, `direction`, `protocol`, `to_address`, `to_port`, `to_application`, `from_address`, `from_port`, `from_application`, `interface_in`, `interface_out`, `log`, `comment` |
| `firewall.ssh_openings` | List of `family`, `rule`, `source`, `ports`, and on a Proxmox node sometimes `closed_interfaces` |
| `firewall.package_guard` | `has_program`, `has_settings`: the two files are there. `is_used`: its folder comes first in the `DPkg::Path` that `apt` uses |
| `firewall.docker_rules` | `ipv4`, `ipv6`, each with `in_file`, `loaded`, `used_by_docker`, `tailnet_rules_come_first` |
| `firewall.other_firewalls` | `services` (a unit with its name in `unit`), `nftables_tables`, `legacy_iptables_tables`, `rules` (`ipv4`, `ipv6`, each a list of `table`, `rule`) |
| `exposure.container_ports` | `containers` (`container`, `image`, `protocol`, `address`, `port`, `container_port`, `scope`), `services` (`service`, `protocol`, `port`, `container_port`, `mode`) |
| `software.packages` | List of `name`, `version`, `architecture`, `source` |
| `software.versions` | `docker`, `tailscale`, `pulse_agent`: a version, or null when it is not installed |
| `schedules.boot_services` | List of `unit`, `description` |
| `schedules.timers` | List of `unit`, `starts`, `next_run_at`, `last_run_at` |
| `schedules.cron_jobs` | List of `file`, `user`, `schedule`, `command` |
| `containers.containers` | List of `name`, `image`, `image_id`, `state`, `restart_policy`, `ports` (`protocol`, `address`, `port`, `requested_port`, `container_port`), `volumes` (`source`, `target`, `is_read_only`), `networks`, `environment_names`, `compose_project`, `swarm_service` |
| `updates.waiting` | List of `name`, `installed`, `available`, `is_security` |
| `updates.lists`, `updates.paid_plan`, `updates.release` | `refreshed_at`; `security_count`; `newer`: a name such as `Ubuntu 26.04 LTS`, or null |
| `updates.held` | List of names |
| `updates.unfinished` | `is_cut_off`, `packages`: what an installation that was cut off has left. Nothing while `dpkg` works |
| `updates.restart` | `needed`, `reasons`, `since` |
| `updates.automatic_run` | `last_run_at`, `last_success_at`, `result` (`succeeded`, `failed` or null), `problem` |
| `accounts.login_users` | List of `name`, `user_id`, `group_id`, `home`, `shell`, `password` (`set`, `locked`, `empty` or `missing`) |
| `accounts.admin_groups` | The members of each group, by its name |
| `accounts.sudo_rules` | List of `file`, `text`, `without_password` |
| `tailscale.service` | A unit |
| `tailscale.connection` | `connected`, `state`, `tags`, `key_expires_at`, `addresses` (`ipv4`, `ipv6`) |
| `tailscale.name`, `tailscale.ssh` | `full_name`; `on` |
| `tailscale.serve` | `ports` that Tailscale Serve offers on the machine's own address. Empty without Serve. Since 1.17.0 |
| `services.fail2ban`, `docker`, `pulse_agent`, `vlagent`, `journal_upload` | A unit |
| `services.log_delivery` | `servers` with `address`, `waiting_bytes`, `waiting_since`, `bytes_per_day` (null in the first hour), `overflow_bytes`, `overflow_at`, `refused_blocks`, `refused_at`; `buffer_bytes`, `looked_at`, `answered_at`, `uploaded_until`, `journal_gap_at`, `clock_ahead_seconds`, `clock_wrong_at`, `suppressed_lines`, `suppressed_at`, `suppressed_from` |
| `system.machine_id` | `id`, from `/etc/machine-id` |
| `services.automatic_updates` | `turned_on`, `units` (a unit or null, by its name) |
| `services.time_sync` | The name of the program's unit in `unit`, and the fields of a unit |
| `services.clock` | `synchronized`: whether the system says that its clock is synchronized |
| `services.journal_storage` | `persistent` |
| `recovery.fleet_restore_ssh`, `fleet_rollback` | `present`, and when it is true `sha256`, `owner`, `mode` |
| `recovery.undo` | `armed` and `last_run`, as in "What `status` prints". `saved_at` is the time in `rollback/saved/complete`, also when nothing is armed, or null without that file. Not `armed_by`, `seconds_left` or `blocked_by` |
| `recovery.lockdown` | `locked_down` and `confirmed_at` from the mark, false and null without one. `restore_goes_back_to`: when the state for `fleet-restore-ssh` was saved, or null |
| `kernel.mounts` | List of `mount_point`, `type`, `device`, `wanted_read_only` (null without a line in `/etc/fstab`), `is_read_only`, `is_stopped` |
| `kernel.log` | List of `after`, `cursor`, `since`, `until`, `is_behind`, `first_at`, `lost_since`, `oldest_at`, `gaps` (each with `since` and `until`), `messages`, and `mounted` (devices that were mounted). `messages` is a list of `kind` (`disk_error`, `disk_reset`, `filesystem_error`, `filesystem_stopped`, `hardware_corrected`, `hardware_uncorrected`, `overheating`, `out_of_memory`, `out_of_memory_limit`), `subject`, `count`, `first_at`, `last_at`, `last_message` |
| `kernel.memory_errors` | `corrected`, `uncorrected`, both since the last start |
| `kernel.temperatures` | List of `chip`, `label`, `degrees`, `high`, `critical` |
| `kernel.filesystem_errors` | List of `name`, `identifier`, `type`, `device`, `errors`, `last_error_at`, `lost_files`, `state` |
| `kernel.boot` | `id`, `started_at`, `stopped_in_order`, `started_by_setup` |
| `health.virtualization` | `type`, `is_container` |
| `health.disks` | List of `name`, `device`, `device_type`, `model`, `serial`, `size_bytes`, `kind` (`hdd`, `ssd`, `nvme` or null), `state`, `problem`, and `health` with `passed`, `failing`, `warnings`, `wear_percent`, `media_errors`, `reallocated`, `pending`, `temperature`, `temperature_limit`, `power_on_hours`, `error_log_count`, `self_test` |
| `health.arrays` | List of `name`, `identifier`, `level`, `is_running`, `expected_members`, `working_members`, `failed`, `is_broken` (only from Linux 6.12 on), `work`, `work_percent`, `mismatches` |
| `health.scrubs` | List of `name`, `type`, `state` (`finished`, `running`, `stopped`, `rebuilding`, `replaced`, `never`), `finished_at`, `errors` |
| `proxmox.node` | `name`, `version`, `in_cluster` |
| `proxmox.storage` | List of `name`, `type`, `enabled`, `active`, `shared`, `content`, `size_bytes`, `used_bytes` |
| `proxmox.guests` | List of `id`, `kind`, `name`, `state`, `is_template`, `starts_at_boot`, `cores`, `memory_bytes`, `disks` (`name`, `storage`, `size_bytes`), `networks` (`name`, `bridge`, `vlan`, `hardware_address`, `addresses`, `complete_families`). An address has `address`, `family`, `prefix_length`, `scope`, and `source` (`running` or `settings`) |
| `proxmox.firewall` | `is_on`, `policy_in`, `policy_out`, `guests` (`id`, `is_on`, `policy_in`, `policy_out`), and `rules` with `level` (`cluster`, `node`, `group` or `guest`), `owner`, `direction`, `action`, `macro`, `enabled`, `protocol`, `source`, `destination`, `source_port`, `destination_port`, `icmp_type`, `interface`, `comment` |

Part of the answer of a machine that is locked down, with example values:

```json
{
  "services": {
    "docker": {
      "status": "known",
      "value": { "running": true, "starts_at_boot": true, "active_state": "active", "enabled_state": "enabled" }
    },
    "time_sync": {
      "status": "known",
      "value": {
        "unit": "chrony.service",
        "running": true,
        "starts_at_boot": true,
        "active_state": "active",
        "enabled_state": "enabled"
      }
    },
    "clock": { "status": "known", "value": { "synchronized": true } },
    "pulse_agent": { "status": "unknown", "reason": "not installed" }
  },
  "recovery": {
    "undo": { "status": "known", "value": { "armed": false, "saved_at": null, "last_run": null } },
    "lockdown": {
      "status": "known",
      "value": {
        "locked_down": true,
        "confirmed_at": "2026-12-30T08:10:26Z",
        "restore_goes_back_to": "2026-12-30T08:05:12Z"
      }
    }
  }
}
```

### Why it is made this way

- **It never runs `ufw`.** Even `ufw status` opens UFW's lock file for writing and waits for it. The rules come from the
  `### tuple ###` lines in `user.rules`, where `ufw status` gets them as well. This also shows them while UFW is off.
- **UFW is active only if its `ufw-user-input` chain exists.** After `ufw disable` the first jumps stay in `INPUT`. The
  first version looked only at those, and reported a stopped firewall as active.
- **It reads every table, not only `filter`.** A redirect in `nat` can open a closed SSH port under another number.
  Rules that Docker and Tailscale write into the built-in chains are recognized by their whole text. A new Docker or
  Tailscale version may write new ones, which then show up as `other_firewalls.rules`. Check that when raising a version.
- **A bridge of Docker with a chosen name** is known because `fleet-audit` asks Docker for its networks. While Docker does not run, only
  `br-fleet-worker` is known, and the address of another one is listed as private until the next look. A bridge that Docker shares with a network card, such as `vmbr0`, stays one of the machine.
- **Docker is asked only while it runs.** Connecting to its socket would start a stopped Docker.
- **`sshd -T` leaves out `Match` blocks and the options in `SSHD_OPTS`,** so either could turn passwords on unseen.
  They are listed separately.
- **Mounts are those of the first process.** `fleet-audit.service` protects the machine with mounts of its own, and
  `lsblk` would list `/home` and `/root` as places where the disk is mounted.
- **ZFS and Btrfs are asked only when the kernel has them loaded.** `zpool` can load the module by itself, which would be a change.
- **LVM is asked with `--readonly --nohints`.** Otherwise `pvs` and `lvs` take locks and write under `/run`.
- **Accounts come from the files,** because asking the system could reach a directory server. If
  `/etc/nsswitch.conf` names other sources, the result is `partial`.
- **apt is asked without its cache files** (`Dir::Cache::pkgcache` and `srcpkgcache` empty). As root it would write them again in `/var/cache/apt` each time. It takes no lock, so it also answers while an update runs. Its nameless
  temporary files go to memory, so that a full disk does not stop it.
- **systemd-resolved is asked only while it runs,** because the question would start it.
- **Command lines of running programs are not reported at all.** A secret in the middle of one cannot be told from an
  ordinary word. Program, path and unit identify it well enough.
- `hide_secrets` guesses. It runs over text that people write: sudo rules, cron commands, descriptions of units, comments of Proxmox's firewall, key options and comments, UFW comments,
  `Match` settings and error messages. A password that looks like an ordinary word, in a place no pattern knows, stays
  visible.
- Lines in `authorized_keys` that are not keys are reported by number only. Someone may have pasted a private key.
- **Any user can write the files that it reads as root.** So a key file that is a pipe, folder or device is refused
  before it is opened, text is cut at 1000 characters because the patterns get slow on long text, and names that users
  choose, such as control groups below their own slice, are not believed. One bad file must never hide the others.
- `sshd -T` sorts its own listening addresses with a UDP `connect` to `0.0.0.0` and `::`. It shows in `strace`, but
  sends nothing.

### What the provider says about addresses

An address alone does not tell what it is for. cloud-init keeps the data that the provider gave the machine at its start, and
some providers name each address there. `fleet-audit` reads that file and asks no metadata service.

| Format | Where in the file | Checked |
|---|---|---|
| OpenStack's `network_data.json` | `ds.network_json.networks`, each with `id` and `ip_address` | On DigitalOcean on 2026-12-30, with Debian 13, Ubuntu 24.04 and 26.04. The names are `public-ipv4`, `public-ipv6`, `anchor-ipv4` and `private-ipv4` |
| DigitalOcean's own | `ds.meta_data.interfaces` | No. Made after the provider's documentation. The machines above did not have it |

- It reads `/run/cloud-init/instance-data-sensitive.json`, which only root can read. The file for everybody,
  `instance-data.json`, has `redacted for non-root user` in place of the names on Ubuntu. The first version read that one and
  found nothing there.
- **The file also holds passwords and the owner's start script.** Never report anything else from it.
- `v1.cloud_name` is how cloud-init got the data, and not always the provider: on DigitalOcean it is `configdrive`.
- No other provider was checked. OpenStack itself calls its networks `network0`, which says nothing, so Fleet then uses only
  what the network looks like.

### What it cannot see

- Whether a port answers from outside. Provider firewalls and routers are invisible from inside.
- Programs that listen inside a container or another network namespace, unless Docker publishes the port. Podman.
- Tailscale Serve and Funnel settings, and ports that Tailscale answers by itself, such as Tailscale SSH on 22.
- Rights that come from elsewhere: polkit, setuid programs, cron jobs.
- Rules added to Docker's own chains, such as `DOCKER`. They change with every container.
- Foreign nftables tables where the `nft` program is missing. The check is then `partial`. The `base` role installs
  the `nftables` package for this reason, because Debian 13 has no `nft` until Docker is installed. The package's own
  service must stay off: an enabled `nftables.service` counts as a second firewall.
- The disks of a machine from inside a container: `lsblk` would show those of the host.
- The health of the disks, memory and sensors below a virtual machine or container.
- When an md array was last checked. The kernel does not keep that.
- Timers and services of a single user (`systemctl --user`), jobs of `at`, and packages that did not come through dpkg, such as snaps.
- What is behind a hardware RAID controller: its array looks like one disk. Two paths to the same disk look like two disks.
- Anything that a program with root rights hides on purpose. A changed `fleet-audit` can say what it wants.

### On the Fleet host

Fleet does not log in to its own machine, so `fleet-audit.timer` runs the audit 2 minutes after a start and then every
hour, and [`fleet-audit.service`](../bootstrap/roles/audit/templates/fleet-audit.service.j2) saves it as
`/var/lib/fleet/audit/latest.json`. Other machines get only the script.

- When the saved answer is missing or older than the program, its service or `vlagent.service`, which names the log servers, the role starts the audit once (`renew.yml`), so that the file does not wait for the timer. It compares the ages of the files, because the role `firewall` installs the same program earlier in the play and this role then has nothing to change. It does not wait for the end, and a failed audit does not fail the run: the next run starts it again.
- Fleet reads the file only with its own tasks: by default hourly for public SSH, UFW and the errors of the kernel, every 6 hours for the other checks, and daily for disks and the specs, and at each start of the worker for the specs. **Check now** on the tab Checks reads it for the checks, and the one on the tab Hardware for the hardware.
- The role does this when the play contains the `fleet_app` role (`audit_saves_result`), so also with `--tags audit`.
- Only root and the group `fleet-audit` can read it. A container needs the **number** of that group
  (`getent group fleet-audit`), and must mount the folder, not the file: each run replaces the file with a new one, and
  a mounted file would stay the old one forever.
- `/var/lib/fleet` becomes 0711, because the installer creates it for root alone. Everything else in it must keep its
  own 0700.
- After a failure the old file stays. Look at `generated_at`, and treat an old one as `unknown`.
- The service can write only to that folder (`ProtectSystem=strict`) and to `/run/fleet-audit`, where it tries the files of UFW (`FLEET_REHEARSAL_FOLDER`). systemd makes that one for each run and removes it. Before the program it makes `/run/sshd` when it is missing, without which `sshd -T` answers nothing.
- systemd refuses more than 5 starts in 10 seconds. That matters only in tests.

## Role: benchmark

Installs `fio`, `iperf3` and `openssl`, and nothing else. It has the tag `never`, so it runs only with `--tags benchmark`, in `machine.yml` and `proxmox.yml`. Fleet runs it at the first benchmark of a machine.

- **No server of `iperf3`:** its package asks whether to start one, and the role answers no before the installation. Then it makes sure that the unit is stopped and disabled, but not when `iperf3` was there before, because the owner can have a server on purpose.
- When all three are there the role does nothing. The programs stay installed.

**`files/fleet-benchmark` is not installed.** Fleet sends it for each run, so no old copy ever runs. It is in this folder because it belongs to the role and has its tests here. By hand, as root:

- `python3 -IB fleet-benchmark check` prints what is in the way, and changes nothing.
- `run` expects `/run/fleet-benchmark/plan.json`, and a file `seen` beside it that somebody touches. It ends 90 seconds after the last touch. `startScript` in `src/worker/benchmarks/onMachine.ts` shows how to start it.

| Test | How |
|---|---|
| CPU | `openssl speed` with SHA-256 and 16 KB blocks, 5 seconds with one thread and 5 with all, by the clock (`-elapsed`), so that CPU time that others take shows |
| Disk | `fio` with the settings of YABS: half reads, half writes, 4k, 64k, 512k and 1m, 30 seconds each, on a file of 2 GB |
| Response time of the disk | `fio` with one read of 4k at a time, 10 seconds |
| Network | `iperf3` with 8 connections, 3 to 10 seconds out and as long in for each location, and `ping` |

- **The test file has no name.** It is made in `/var/lib` without one (`O_TMPFILE`), and `fio` gets it as an open file. Where the filesystem cannot do that, its name is removed before the first byte is written, and the service deletes that name too. Its content is random, because some disks do not store what they can compress.
- **The traffic limit** is measured at the interfaces with a default route, every 0.05 seconds, in and out together and with the traffic of all other programs. A first test of 50 MB shows how fast the connection is, and is made larger until its time can be measured. When 3 seconds at that speed do not fit into what is left, nothing more is used for that direction. Otherwise the test gets an equal share of what is left, and more only to reach 3 seconds. It is stopped as soon as it is clear that 3 seconds do not fit after all. Time counts from the first data, because with a response time of 230 ms `iperf3` needs 3 seconds to connect. When one direction was too fast, the other one of that location is not tried. When the default route moves or a counter begins again, the whole network test ends, because nobody knows any more what was used.

## Proxmox nodes

[`bootstrap/proxmox.yml`](../bootstrap/proxmox.yml) sets up a node with Proxmox VE 9. **Never use `machine.yml` or `central.yml` for one.**
They would upgrade and restart it, and install UFW and Docker. Both stop there before any change, and so does each of the roles
`base`, `sshd`, `firewall`, `docker`, `dokploy_panel`, `dokploy_remote`, `fleet_app` and `lockdown` when it runs alone: they
start with `not_proxmox`. The other way round, `proxmox_node` stops `proxmox.yml` on any other machine and on another major version.

Nothing in it upgrades Proxmox, restarts the node, changes its hostname or `/etc/hosts`, or touches a guest.
`fleet_name` is only the name on the tailnet. The roles take the name of the node from `/etc/pve/local`.

| Order | Role | Does |
|---|---|---|
| 1 | `proxmox_repositories` | Turns off the enterprise repositories and turns on `pve-no-subscription`, through Proxmox's own API, and refreshes the lists. The old files are in `/var/lib/fleet/apt-before-fleet`. Does nothing on a node with a subscription |
| 2 | `proxmox_clock` | Timezone UTC, the same `base_machine_timezone` as everywhere. Time sync stays with chrony, which Proxmox brings. Never systemd-timesyncd, which would replace it |
| 3 | `proxmox_users` | Installs sudo, runs `user`, adds the same keys for root, and opens `fleet_ssh_port` beside port 22 |
| 4 | `tailscale` | With Tailscale SSH off, because it would take port 22 of the tailnet address away from the server that Proxmox uses |
| | `proxmox_dns`, also with the tag `tailscale` | Turns off Tailscale's DNS settings on a node that was on the tailnet already. For a new one `fleet_tailscale_accept_dns` does. Containers get a copy of the node's at each start. One behind the node's address translation reached the address that Tailscale puts there, but one with a public address has no way to it |
| 5 | `audit` | `fleet-audit` with the section `proxmox` |
| 6 | `proxmox_ssh` | Only by name, and only over the tailnet. No passwords over SSH |
| 7 | `proxmox_firewall` | Only by name, and only over the tailnet. Closes every port that no rule allows |

From a workstation it takes two runs, because the last two refuse a connection that does not come over the tailnet:

```
ansible-playbook -i <inventory with the public address> bootstrap/proxmox.yml
ansible-playbook -i <inventory with the tailnet address> bootstrap/proxmox.yml --tags proxmox_ssh
ansible-playbook -i <inventory with the tailnet address> bootstrap/proxmox.yml --tags proxmox_firewall
```

The key of the run must be in `fleet_admin_ssh_keys` or `fleet_setup_ssh_keys`, because `proxmox_ssh` logs in as the admin user with it.

### SSH on a node

- **Port 22 and root with a key stay.** Nodes of a cluster log in to each other that way (`PVE::SSHInfo`). `/etc/ssh/sshd_config`
  and the files in `/etc/pve` are not changed. Fleet's settings are in `00-fleet-port.conf` and `00-fleet.conf` in `/etc/ssh/sshd_config.d/`. The command that the app shows
  for a machine without SSH puts both ports into the second one, so until `proxmox_ssh` replaces it the ports are named twice. SSH logs an error for that and opens each once.
- **5822 is for Fleet after the setup,** as on every machine. Until `proxmox_ssh` has run, it accepts
  whatever 22 accepts.
- **When another file wins,** `proxmox_ssh` undoes its change and names a missing `Include` line, or else lists each line that sets the same option, in the order in which sshd reads the
  files (`find-other-settings.yml`). `sshd -T` shows only the result, not where it comes from.
- **No `Match LocalPort` in these files.** With one, a plain `sshd -T` fails, and `fleet-audit` and the roles use it.
- `/root/.ssh/authorized_keys` is a link into `/etc/pve`. Ansible's module would put a file in its place, so lines are only added.

### The firewall of a node

It is Proxmox's own, with rules that have the comment `fleet`. **Everything is closed that no rule allows** (`policy_in: DROP`), over IPv4 and IPv6.
The rules are worked out in [`vars/main.yml`](../bootstrap/roles/proxmox_firewall/vars/main.yml). Proxmox reads them in this order:

| Order | Rules | Where |
|---|---|---|
| 1 | Loopback, answers to connections of the node, and IPv6 neighbour discovery with router advertisements | Built in |
| 2 | Accept `tailscale0`. Then, not at home, drop TCP 22, 111, 3128, 5822, 5900 to 5999, 8006 and 60000 to 60050, and UDP 111, on each interface with a default route or a public address | Fleet, on top of the list of the node |
| 3 | The owner's rules of the node, then those of the datacenter | The owner |
| 4 | Accept ping, answers of a DHCP server, MLD queries, SSH from `fleet_home_network` at home, everything from internal bridges, and `proxmox_firewall_open_ports` | Fleet, at the end of the list of the datacenter |
| 5 | Accept the panel, consoles, SPICE, SSH on 22 and moving guests from the ipset `management`, which has the network of the node's own address | Built in |
| 6 | Drop, without the messages about packet sizes and unreachable hosts | Built in, from `policy_in` |

- **The drops in 2 are not left over from before.** On a rented node, the network in 5 is the provider's, so the neighbours would get in. The ports of
  5 that are not in 2 would be open to them, so compare the two after an update of Proxmox (`enable_host_firewall` in `PVE/Firewall.pm`).
- **Why 4 is at the end of the datacenter's list and not on the node:** the rules of the node come first. There, "accept `vmbr1`" would win over a rule
  of the owner that closes something to guests.
- **Tailscale's UDP port has no rule,** as on other machines. `tailscaled` opens it itself in its chain `ts-input`, which comes before Proxmox's.
- **Internal bridges** are found: those without a default route that only guests are on, and the VLANs of the node on them (`vmbr1.10`). Guests there keep the
  DNS, DHCP or proxy of the node. `proxmox_firewall_internal_interfaces` replaces what was found.
- **Everything else is closed and named in the output:** a second network card, a VPN, an Open vSwitch bridge, whose ports the system does not show, and a bridge with a
  network card or the end of a VPN in it, also with a private address or connected through another bridge. At a provider such a private network can have other customers in it. The exception is 5: when the
  node's own name leads to an address there, that network reaches the panel and SSH.
- **The place of Fleet's rules is checked too.** Proxmox's panel puts a new rule on top. On the node that is above 2, where a wide one would open the panel
  and SSH until the role runs again and moves its rules up. Under Datacenter it is below 2. So the guide sends the owner there.
  When anything in one list is missing or moved, all of Fleet's rules of that list are made again, and then the old ones go. A run that was cut off is repaired by this too.
- **A bridge or VLAN that is made later is closed** until the role runs again or the owner adds a rule. Its guests still reach the internet, but get no DHCP or DNS from the node.
- **Guests bridged to the public interface** reach the node only as the internet does.
- **Forwarded traffic is not affected.** The default is for packets to the node itself. What passes through to a guest has other chains, and only a
  guest with its own firewall is filtered there.
- **A name with a hyphen cannot be in a rule,** such as Docker's `br-0a1b2c3d4e5f`. Proxmox leaves such a rule in the file out without a word. The role names these bridges in its output.
- **`proxmox_firewall_open_ports`** is for runs from a workstation, with the setting in the inventory. Fleet does not pass it, so a setup from the app
  takes these rules away again. There, add the rule under Datacenter > Firewall in the panel. Fleet never removes it.
- **The decision to change is an include, not a block:** a block asks its condition again for every task in it, which failed while the rules were read a second time, and the
  undo is one of those tasks. The timer then restored the node.
- **Rules without the comment `fleet` are the owner's and stay.** What they allow stays open, except for the ports in 2, which exist only when the node is not at home. A `policy_in` that the owner has
  set becomes `DROP`, and the output says so.
- **A node with the rules of an earlier version** (`policy_in: ACCEPT`): the undo is armed, the new rules are added, then the old ones are
  removed, and the default changes last, after a look whether the undo still waits. So nothing that stays allowed is closed in between, and no closed port opens.
- **At home,** SSH stays open from `fleet_home_network`, as with UFW. The drops in 2 are left out, so 5 lets the network of the node open the panel. The node must be behind a router: with a public IPv4 address of its own, that network is the provider's. Without a
  known home network the role is skipped with a note.
- **Turning it on broke guests behind address translation** whose network card has the box "Firewall" ticked. Packets pass connection
  tracking twice then. The addition `pve-firewall.service.d/fleet.conf` has the fix from Proxmox's manual, a tracking zone
  of its own for `fwbr+`. `nf_conntrack_allow_invalid` is on for guests whose answers take another way.
- **Skipped with a note, before any change:** on a node of a cluster, because the switch and the default are the same for all nodes, and could cut the owner off from one that Fleet does
  not know; when somebody else has set up the firewall; when the node uses Proxmox's nftables version, which was not tested; and when
  the firewall of a guest is switched on already, because it would start to work with the switch and could cut the guest off.
- **Making a cluster afterwards** over the public address does not work, because 22 and 8006 are closed there. A node that joins this one gets the datacenter's part:
  the default and the rules in 4, also "accept `vmbr1`", which can be a network with others in it there. It does not get the rule for `tailscale0`. The drops in 2 stay on the first node, so the others do
  not reach its SSH, panel and port for moving guests over a public interface. From
  then on the role skips both nodes, so the owner has to look after these rules.

### How the last two roles undo themselves

Both use "The undo tool". On a node it also saves `/etc/pve/firewall/cluster.fw`, `/etc/pve/local/host.fw`, the folder with the addition, and
the `bridge-nf-call` settings that `pve-firewall` changes. It stops `pve-firewall` before it puts the files back, and waits for
`pve-cluster` at boot, because `/etc/pve` is empty before that.

Before that, `proxmox_way_in` stops both when Tailscale does not start at boot or its key expires within 90 days, as lockdown does.

Each role proves the way in, arms, changes, opens a **new** connection over the tailnet, and confirms. When that login fails, the role undoes the change
at once. When the run is cut off, the timer does. They refuse to run on the node itself (`ansible_connection: local`), where nobody can prove a login from outside.

## Role: lockdown

Closes public SSH. Files: [`bootstrap/roles/lockdown/`](../bootstrap/roles/lockdown/). Run it with
`install.sh --lockdown <name>`, or `--lockdown root@<ip>`. The role never confirms its own work: that takes a login
from outside. Fleet runs the same role and does the steps of the workstation itself: "Closing public SSH" in
`docs/architecture.md`.

| Step | Where | Detail |
|---|---|---|
| Prove access | Workstation | Two separate new logins over the tailnet, with sudo. The public address is never tried as proof |
| Check | Role, `check.yml` | Everything below. All problems are shown at once, and nothing is changed |
| Arm | Role, `arm.yml` | `fleet-rollback arm`, then a copy of the saved state for `fleet-restore-ssh` |
| Apply | Role, `apply.yml` | Includes `sshd` and `firewall` with `fleet_locked_down: true` |
| Test | Role, `probe-ssh-locally` | Those of 22 and `fleet_ssh_port` that something listens on must be silent over IPv4 and IPv6. Otherwise the undo runs at once |
| Read the rules | Role, `fleet-audit` | No rule, loaded or saved, may let TCP reach a port of SSH from outside the tailnet, whoever wrote it: `firewall.ssh_openings`. SSH may answer on no other port, also not behind a proxy (`ssh.listening`), and no other SSH server may start with the machine (`ssh.at_next_start`). Otherwise the undo runs at once |
| Restart | Role, `run.sh` | With `fleet_lockdown_reboot`. The undo stays armed |
| Confirm | Workstation | A new login over the tailnet, then `fleet-rollback confirm lockdown` |
| Look from outside | Workstation | 22 and `fleet_ssh_port` must not answer on the public address. When this is left out: "Looking from outside" |

**It refuses unless** Tailscale is connected and starts at boot, the Tailscale key lasts at least 90 days, the admin
user has sudo, the firewall role has been applied, no other undo is armed, `fleet_rollback_minutes` is at least 5, and
no UFW rule without the comment `fleet` lets the internet reach 22 or `fleet_ssh_port`. That includes port ranges,
`OpenSSH`, and rules for one source address. At home, rules for a private network are fine. From a workstation with
Ansible, the connection must be over the tailnet. A machine that is closed already must also have nothing in the files of UFW that would open SSH when they are loaded, because the undo would load it.

These facts come from running `fleet-audit` itself, so there is one place that reads UFW's files and Tailscale.

### If something goes wrong

- **The role fails halfway:** it runs the undo at once.
- **Someone runs `fleet-restore-ssh` while the role works:** the role notices at its end that the undo is not the one it
  armed, and goes back to its own copy of the state it began with, `/var/lib/fleet/rollback/lockdown-run`. The same when
  someone confirms the undo too early. Before this check, public SSH ended closed with no mark and no undo.
- **The timer cannot be started again:** `fleet-rollback arm` undoes the change at once and exits with 1.
- **Nobody confirms:** the undo runs. It waits 15 minutes while the role works, because the `sshd` role alone
  may wait 10 minutes for another program that uses apt, and an undo in the middle would leave the later steps without
  one. When the role is done, the wait begins again with `fleet_rollback_minutes`. For a restart it is 15 minutes, and once the machine is back
  `fleet_rollback_minutes` again. So 5 minutes only have to cover Tailscale's start and one login, never a slow restart. When nobody can begin that wait, because the machine did not
  come back on the tailnet, it is 15 minutes after the restart began.
- **The installer gives up** `fleet_rollback_minutes` plus 5 minutes after it lost the connection. By then the undo
  has run, unless the machine needs more than 5 minutes to start. Then it is 15 minutes after the change. For that text `LONGEST_UNDO_MINUTES` in
  `install.sh` repeats `lockdown_apply_minutes` of the role.
- **The installer is stopped:** the same command attaches to a lockdown that is still running. Shortly afterwards it
  refuses, because the undo is armed. Try again when it has run.

### How the machine remembers it

The file below is **the mark**. "Marked as locked down" in this file always means that it is there. What Fleet has saved about the machine, and what its page says, are two other things: see "Closing public SSH" in
`docs/architecture.md`. A Proxmox node never has the mark: its setup closes SSH with other roles, which confirm under their own names.

`fleet-rollback confirm lockdown` writes `/etc/ansible/facts.d/fleet_lockdown.fact`. The roles read
`fleet_is_locked_down` from `group_vars/all.yml`, which is true when either that fact or `fleet_locked_down` is. So a
normal run keeps public SSH closed, and a `fleet_locked_down: false` in a settings file cannot open it again. Only
`fleet-restore-ssh` or an undo can.

- The mark is written by the undo tool, not by a separate step, so there is no moment in which the lockdown is
  confirmed but not marked. If the tool is stopped halfway, the undo is still armed and removes the mark.
- The mark is no proof. At the end of a normal run `install.sh` asks `fleet-audit` which rules let SSH in from the internet, names them, and says that it did not try it from outside. Only `--lockdown` does that.
- The mark is part of the saved state. Every undo, and `fleet-restore-ssh`, puts it back as it was. When the saved state is damaged, they remove it.
- It is not written before the login from outside. A normal run in that time would see the mark, find the undo armed,
  and confirm the lockdown by itself.

### fleet-restore-ssh

Restores the firewall and SSH settings from **before the first lockdown**, kept in `/var/lib/fleet/before-lockdown/`.
It needs no free space, works without the tailnet, and is tried again by the timer when it could not finish. When the copy is missing or damaged, it opens SSH on those of 22 and
`fleet_ssh_port` on which it listens, removes the mark, changes nothing else, and says so.
A later lockdown run replaces the copy only if the machine was open at that time. Otherwise the copy would hold a closed
state. UFW rules that were added after the lockdown are lost, and a normal run adds Fleet's again.

### Which login is the proof

The normal SSH server on `fleet_ssh_port` with the key, because it does not depend on the SSH rules in the Tailscale policy. With
`fleet_sshd_mode: off` that server goes away, so the proof is then Tailscale SSH on port 22 of the tailnet address,
before and after. If the policy uses `"action": "check"`, Tailscale waits for an approval in the browser and the
installer waits with it.

A second lockdown on a locked machine changes nothing, arms nothing and does not restart. Run it to change
`fleet_sshd_mode` to `off`.

## Tested versions of the network roles

On Ubuntu 24.04, Ubuntu 26.04 and Debian 13: Tailscale 1.106.6, Docker 29.10.2, containerd 2.4.3, Buildx 0.39.1,
Compose 5.8.1, all with iptables in its `nf_tables` form. On all three, Docker puts `DOCKER-USER` first in `FORWARD`,
for IPv4 and IPv6, and leaves its content alone when it restarts. A restart of `tailscaled` puts Tailscale's chain before it.

- Ubuntu starts SSH through `ssh.socket`, and Debian 13 through `ssh.service`. The undo tool restores whichever was on.
- Debian 13 comes without UFW and `nft`. The role installs UFW.
