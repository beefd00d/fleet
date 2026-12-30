# Fleet: Testing

| | |
|---|---|
| Version | 0.9.2 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 19:50 CST |

## Checking bootstrap/ without a server

In `bootstrap/`, with a virtual environment in `.venv` (ignored by Git) that has `requirements.txt` and
`ansible-lint`, and the collections from `requirements.yml` installed with `--no-deps`:

```
ansible-lint --offline --profile production central.yml machine.yml roles/<role>
shellcheck -x -P .. install.sh remote/*.sh
```

The pinned ansible-core runs on Python 3.12 to 3.14 only. On 3.15 it stops with `module 'dataclasses' has no attribute
'_is_type'`. `uv venv --python 3.13 .venv` helps.

### fleet-audit

```
python3 -m unittest discover bootstrap/roles/audit/tests
```

Needs only Python. `samples/` holds output recorded on each supported system, with example addresses. When a system is
added or its output changes, record it again with the commands that `fleet-audit` runs, and replace every real address.
Example addresses count as `reserved`, never `public`, so scopes are tested separately.

## Static checks

```
ansible-lint bootstrap/roles/tailscale bootstrap/roles/firewall bootstrap/roles/docker
shellcheck bootstrap/roles/firewall/files/*
```

## Location lookups in tests

`tests/locationDatabase.ts` builds a small file in the format of DB-IP, from records in `tests/recorded/`, so that example
addresses have a place. The real file is never downloaded in a test. After a change to the matching, also try it by hand
with the real file: the made-up one has only the names that the test expects.

## Real servers

Tailscale, the firewall and lockdown are tested on disposable virtual machines, never with mocks alone.
A test must only ever connect to machines it created itself, and must check that before every connection.

### The installer on a new VM, with nobody present

```
./bootstrap/install.sh --machine-only --yes --name atlas --location nyc --admin-user alex --domain example.dev \
  --admin-key-file test.pub --ssh-identity test --ssh-option StrictHostKeyChecking=accept-new root@192.0.2.10
```

Set `XDG_STATE_HOME` to a temporary folder, so tests do not leave entries in `~/.local/state/fleet`. After a
rebuild, delete that folder, because the VM has a new host key.

Test on Debian 13, Ubuntu 24.04 and Ubuntu 26.04. They differ in how SSH starts, in time sync and in sudo.

- **Second run:** the same command must ask nothing and report `changed=0`.
- **Without `--machine-only`:** a later run must say that it uses it again, and not start `central.yml`.
- **Dropped connection:** kill the local `ssh` processes during "Upgrade all packages", and separately
  `install.sh` itself. The same command attaches again.
- **Failure:** put a wrong `fleet_timezone` in `/etc/fleet/bootstrap.yml`, run, correct it, run again.
- **Cut off:** on the VM, `systemctl kill --kill-whom=all -s KILL fleet-bootstrap` as soon as `00-fleet.conf` exists, as
  soon as `jail.d/fleet.local` exists, and while `dpkg` unpacks. The same command must finish, both ports must listen,
  and `fail2ban-client get sshd bantime` must say 1800.
- **Power failure:** the same moments, with `echo b > /proc/sysrq-trigger`. This drops what is not on disk yet, which a
  normal restart does not.
- **Lockout:** before the first run, add one of the states listed under "Role: sshd" in `docs/bootstrap.md`, such as
  `AllowUsers root`. The run must fail, say why, and leave root's login working. To repeat this without rebuilding, use
  another SSH program such as `dropbear` on another port, started after the check for unused machines.
- **Another workstation:** on a finished machine, use an empty `XDG_STATE_HOME`, run without `--admin-user`, then with it.
  `fail2ban` must not ban.
- **`-p`:** start with `Port 2222`, and drop the connection after the `sshd` role. It must reconnect within a minute.
- **sudo with a password:** make a user in the group `sudo` with a password and a key, then remove root's key. Run once on
  a terminal and once with `--yes --sudo-password-file`. Use a password with spaces, quotes, `$` and a backslash, and also
  an admin user that is the first login user. The second run must not ask. Repeat the dropped connection and a restart.
  While it runs, search the command line and environment of every process on both sides for the password, and afterwards
  the journal, `/etc`, `/var`, `/opt`, `/tmp`, the installer's output and its state folder. A wrong password must leave
  no more than one `authentication failure` in the journal and no `/opt/fleet-bootstrap`. Test Ubuntu 26.04 too, because
  it has sudo-rs. Press Ctrl-C at the question with bash 3.2: the terminal must show what is typed again.
- **Preview:** `ansible-playbook -i hosts.yml machine.yml --check --diff` must reach the end, both on a new machine
  and on a finished one.
- **bash 3.2:** run `install.sh` with the bash from the `bash:3.2` image, which is what macOS has.
- **Questions:** wrap the command in `script -qec "..." transcript` and pipe the answers in, because the console
  password is only shown on a terminal.

Do refused-login checks last. `fail2ban` bans the tester for 30 minutes on both ports. A rebuild also ends that.

### Lockdown

Needs a new VM set up by the installer and joined to the tailnet, and a second VM that has IPv6 to look from outside.
Save checksums of `/etc/ufw` and `/etc/ssh`, with names, owners and modes, before each test and compare them after it.

| Test | Expected |
|---|---|
| `install.sh --lockdown` | Confirmed. 22 and 5822 closed on IPv4 and IPv6 from outside. On the tailnet 5822 answers, and Tailscale SSH on 22 |
| The same again, then a normal installer run and a plain `ansible-playbook machine.yml` | `changed=0`, no restart, still closed |
| `tailscale down` as soon as the firewall rules are gone | Not confirmed, exit code 1. Opens by itself with the same checksums, and no `fleet_lockdown.fact` |
| `systemctl disable tailscaled` when `/var/lib/fleet/bootstrap/restart-requested` appears | The same |
| Kill `install.sh` after the role has applied everything | The same |
| A failing task between `sshd` and `firewall` in `apply.yml` | Undone at once |
| Every reason to refuse in `check.yml` | `changed=0`, same checksums, nothing armed |
| `fleet-restore-ssh` from a systemd unit, with every interface down | Public SSH is back after a restart, no fact, and a normal run keeps it open |
| `fleet_sshd_mode: off`, then a restart | `ssh.service` inactive and masked, `ssh.socket` inactive and disabled, also after a second restart. Tailscale SSH works. The undo brings SSH back |
| Cut the power (`echo b > /proc/sysrq-trigger`) as soon as `install.sh` prints "Confirmed" | Still locked down after the start, no undo armed |
| A rule for 5822 in `/etc/ufw/before6.rules` before `--lockdown` | Fails and is undone at once |
| Kill `ufw-init start` in the middle of `ufw reload` | The guard stays, nothing new opens. `ufw --force enable` or a restart takes it down |
| `ENABLED=no` in `ufw.conf` with the rules loaded, then the firewall role | Changed, and `ENABLED=yes` again |
| `fleet_lockdown_reboot: false` | Confirmed without a restart |
| A container on `-p 8080:80` | Closed from outside on IPv4 and IPv6, open on the tailnet |

Trigger the sabotage from a unit started with `systemd-run`, because a login may be what the test cuts off.

### dokploy_panel, dokploy_remote and fleet_app

Needs a central machine with 4 GB and a second machine with 2 GB, both on the tailnet, with UFW, the `DOCKER-USER`
rules and Docker in place. IPv6 is polled from the second machine if the workstation has none.

```
ansible-playbook -i <inventory> central.yml --tags dokploy_panel,fleet_app
ansible-playbook -i <inventory> machine.yml --tags dokploy_remote
```

| Test | Expected |
|---|---|
| Before the first run: flush `DOCKER-USER` for IPv4, then only IPv6; put a `RETURN` before the drop rule; remove the saved rules; turn UFW off | Refused each time, `changed=0`. **Then restore the rules and see the role accept them.** A check that always refuses passes the first half |
| Poll 3000, 80, 443, 8443, 8444 and 8700 on the public addresses, from before the first run until after its end | Never open. Poll 22 too, as proof that the poll works |
| Run again | `changed=0`, same container start times |
| `docker service scale dokploy=0`, then run | `changed=0`, a note, same Swarm node and services |
| `docker service rm dokploy`, then run | Panel is back with its data, same Swarm node |
| `docker swarm leave --force`, then run | Refused, `changed=0` |
| Open `/whoami` on port 8443, with and without a forged `Tailscale-User-Login` | The owner's login both times. Empty from a tagged machine |
| From a container on `dokploy-network`, open the placeholder by container address, name, gateway and host address | Never answers. A container on `fleet-private` does, as proof that the test works |
| Restart both machines | All of the above still holds |
| Register the second machine through the API and read `server.validate` | Docker, Swarm, network, Traefik and tools present, with the versions of the role |


### fleet-audit on a VM

The unit tests did not find that UFW was reported as active after `ufw disable`, so repeat these on a real machine:

- Save the output, change one thing, and compare: `ufw disable`, a user in `sudo`, a key, a settings file for SSH that
  sorts before `00-fleet.conf`, a program on the public address, a container on `0.0.0.0`, a `nat` redirect, a folder in place of
  `authorized_keys`, Docker stopped.
- Put a different made-up word in each place that can hold a secret, such as a container's environment, a unit's command
  line, a sudo rule, a key option and a private key pasted into `authorized_keys`. Then search the output for them.
- `strace -f -e trace=%file,%network fleet-audit` must open nothing but `/dev/null` for writing, and connect only to
  local sockets.
- On a machine set up with `central.yml`, replace the script with one that prints half a line and fails. After
  `systemctl start fleet-audit`, `latest.json` must be unchanged.


### Tailscale, firewall, Docker and the undo

There is no script for these in the repository. Run the roles from a workstation, then check by hand from outside:

```
ansible-playbook -i <inventory> bootstrap/machine.yml --tags tailscale,firewall,docker -e fleet_name=atlas
```

A useful test covers all of this:

- **First show that the test can fail.** With UFW off, a plain listener on a high port must answer from outside.
  Otherwise a provider's firewall may be hiding the result.
- Publish containers on `0.0.0.0` and `[::]`, on the default network **and** on one made with
  `docker network create --ipv6`. They take different paths. See "Published container ports" in `docs/security.md`.
- Probe IPv4 and IPv6 from outside, and the tailnet address, with `fleet_roles` as `[]` and as `[app]`. Repeat after
  `ufw reload`, after `systemctl restart docker` and after a restart of the machine.
- For the undo: arm it, delete the SSH rules, stop `tailscaled` and wait. Repeat with a restart in between.
- Without a second machine that has IPv6, a network namespace joined to the machine by a `veth` pair can stand in for
  an outside IPv6 client. It passes the same rules, but does not test the provider's network.
- Run the role in both ways: from another machine, and on the machine itself with `-c local`. They confirm differently.
