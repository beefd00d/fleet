# Fleet: Testing

| | |
|---|---|
| Version | 0.28.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-30 17:46 CST |

## The web app

`pnpm install`, and once `pnpm test:e2e:install`, which puts a browser into `node_modules`.

| Command | Checks |
|---|---|
| `pnpm lint`, `pnpm typecheck` | oxlint (type-aware, rules in `.oxlintrc.json`), Prettier, TypeScript 7 |
| `pnpm test` | Everything in `tests/unit` and `tests/integration`. Builds Fleet first |
| `pnpm exec vitest run --project unit` | Only the unit tests, without a build |
| `pnpm test:e2e` | Builds Fleet and opens it with sample data in Chromium: computer and phone, light and dark |
| `pnpm build` | Also searches the browser files for server-only text |

- `tests/integration/everyEntrance.test.ts` finds routes in `src/routeTree.gen.ts` and server functions in the built server,
  so new ones are covered by themselves. It was checked by removing the sign-in: every request then failed the test.
- **Do not check only for a word in the HTML.** The data for the browser is in the page too, so the word is there even
  when the server failed to render. Look for an element, or turn scripts off as the browser test does.
- `pnpm dev` loads packages differently from the build and can break alone. It has its own test.
- Browser tests import `test` from `tests/end-to-end/helpers.ts`. It fails a test when the browser logs an error.
  `startOwnFleet` gives a test an empty Fleet of its own, with the first roles and locations, and with `installer: true` also
  what the installer passes on.
- Open pages there with `openPage`. It waits for the scripts of the page. A click before that is lost.
- `ERR_NETWORK_CHANGED` in a browser test means that a network interface of this computer changed, such as when Docker
  makes a network. Run the test again.
- `SCREENSHOT_DIRECTORY=<folder> pnpm test:e2e` saves a picture of every screen, in both sizes and color schemes. Look at
  them after a change of layout.
- `FLEET_TEST_PORT=4273 pnpm test:e2e` uses another port than 4173, for two checkouts at the same time.
- The browser tests build with `NODE_ENV=production`. With `test`, Ant Design gives every element the same id.
- The suggested location in the browser tests comes from `writeExampleLookups`. See "Location lookups in tests".
- Tests use a database in a temporary folder with the real migrations: `tests/testDatabase.ts`.

### Tests of the machine screens

| File | Covers |
|---|---|
| `tests/unit/sharedText.test.ts` | `listChanges`, `machineDetailsSchema` (what it refuses), the search and filters. Has a complete `MachineDetails` that needs every new field |
| `tests/unit/machines.test.ts` | Adding, saving (`updateMachine`, under "changes"), role and location, addresses, against a real database |
| `tests/unit/schema.test.ts`, `migrate.test.ts` | The rules in the database. Fails when the schema has a change without a migration |
| `tests/end-to-end/machine.spec.ts` | Edits a machine: the form, a refused value, the question, the page and the event after it, emptied fields, a change from elsewhere |
| `tests/end-to-end/dashboard.spec.ts` | Table and cards, search, filters, columns |
| `tests/end-to-end/reload.spec.ts` | That nothing moves or changes color during a reload on a computer: it looks at every picture of a slowed browser, and compares a page without scripts to the finished one. Add an element to `watchedByPage` when a page gets a new part. Why it can fail: "The first picture is the last one" in `docs/architecture.md` |
| `tests/integration/everyEntrance.test.ts` | Sign-in and a validator for every server function, by itself |

**Only for a phone, or different there:** every browser test runs in four projects (`playwright.config.ts`): computer
and phone, each light and dark. A test takes `{ project }` as its second argument and asks `isPhone(project.name)` from
`helpers.ts`:

- To look in the right place, choose the locator: `page.getByRole('list', { name: 'Machines' })` holds the cards,
  `.ant-table` the table. Both are always in the page, so a text is found twice. Search inside the one that is shown, or
  add `.locator('visible=true')`.
- To leave the others out: `test.skip(!isPhone(project.name), '<reason>')`.
- After a change of the cards, also call `expectNoSidewaysScrolling` and `expectCardsToHoldTheirContent`, with a long value.

**Sample data:**

| File | Used by |
|---|---|
| `data/` | The real first roles and locations, for everything below |
| `tests/seed/` | Six locations instead of 116,000, for unit tests that need roles and places: `seedDatabase(database, exampleSeedDirectory)` |
| `scripts/sampleData.ts` | Three machines, for `pnpm dev` and for browser tests that open `/` without an address. Added only to a database without machines: delete `.data/` to get a changed sample |
| `tests/end-to-end/manyMachines.ts` | Fifty machines, for tests with `startOwnFleet({ prepare: addManyMachines })`. `prepare` gets the migrated `Database` with the first roles and locations in it, so a test can also insert its own rows |

The four projects share the server with the three machines, so a test that changes something starts its own Fleet.

### Tests of the worker, Settings, backups and updates

| File | Covers |
|---|---|
| `tests/integration/worker.test.ts` | The built worker starts, leaves a job of an unknown type alone and stops cleanly |
| `tests/unit/jobs.test.ts` | Claiming a job, jobs that were cut off, how a job ends |
| `tests/unit/schedules.test.ts` | First schedules, switched off, missed runs, failures, runs that were cut off, 90 days. Of `scheduledTasks.ts` only that nothing starts during an update, in `updates.test.ts` |
| `tests/unit/dbIpCityLite.test.ts` | Lookup and download of the location database, also `fetchMissingLocationDatabase` of the worker |
| `tests/unit/backups.test.ts` | Restoring, refusing a damaged file or another name, the 14 days, the list |
| `tests/integration/database.test.ts` | The commands of `dist/web/database.js`: output and exit codes |
| `tests/unit/updates.test.ts` | The list of releases, `startUpdate`, `settleUpdate`, no work during an update |
| `tests/end-to-end/update.spec.ts` | Both pages of Settings in a browser. "updates, connects again after the restart, and says how it went" **plays the updater**: it writes the status files and restarts Fleet. "makes a backup and shows it" presses **Back up now** |
| `bootstrap/roles/fleet_app/tests/test_fleet.py` | The decisions of the `fleet` program, with containers and database replaced: requests, which version is allowed, checks of a release, watching, undoing, downgrading. `CUT_OFF_STATES` has the containers that a kill or a power failure leaves, with a pretended Docker that behaves as Compose 5 did |
| `bootstrap/roles/fleet_app/tests/test_install_version.py` | Which version of a clone `install.sh` accepts. It cuts the functions out of the script by their names |
| `bootstrap/roles/fleet_app/tests/test_install_closed.py` | What `install.sh` says at its end about public SSH on a machine that is marked as closed |
| `bootstrap/roles/fleet_app/tests/test_install_wait.py` | How long `install.sh` waits for a machine that does not answer, and that it repeats a dropped login but never a refused one, with a clock of its own |
| `tests/unit/fullDisk.test.ts` | What the app does with the errors of a full disk: reading from a copy, restoring in place, the worker that waits. The errors are made up, the disk is not full |
| `bootstrap/roles/fleet_app/tests/test_install_owner.py` | How `--owner-login` replaces an empty answer, and when it is refused |
| `bootstrap/roles/fleet_app/tests/test_preflight.py` | Which listeners make `preflight.sh` refuse a machine, also while its SSH server is stopped or missing |
| `bootstrap/roles/fleet_app/tests/test_install_ports.py` | How `install.sh` learns and checks the ports, whether an address is on the tailnet, that its defaults are those of the roles, and the files that `start.sh` writes for `--build` and `--allow-downgrade` |
| `tests/unit/version.test.ts` | The same version in `package.json` and `bootstrap/VERSION`, with notes |

No test covers `fleet restore` or an update with real containers. That is done by hand: see "Releases, updates and backups".

### The images

```
docker build --file docker/web.Dockerfile --tag fleet:web .
docker build --file docker/worker.Dockerfile --tag fleet:worker .
```

There is no script for the rest. Run both on one new volume and one network with `--read-only --tmpfs /tmp --cap-drop ALL`,
and publish `web` on `127.0.0.1`. Check that:

- `web` becomes healthy and logs `The database is up to date`. On the new volume `applied` is the number of files
  `drizzle/*.sql`, and after a restart it is 0. The worker says it is ready.
- `/` gives 401 without a login, 403 with another one and 200 with the owner's.
- The owner's login sent from a container on the same network gives 401.
- `ansible --version` works in the worker, and both stop with exit code 0.

## Checking bootstrap/ without a server

In `bootstrap/`, with a virtual environment in `.venv` (ignored by Git) that has `requirements.txt` and
`ansible-lint`, and the collections from `requirements.yml` installed with `--no-deps`:

```
ansible-lint --offline --profile production central.yml machine.yml
shellcheck -x -P .. install.sh remote/*.sh roles/firewall/files/* roles/firewall/tests/*.sh roles/lockdown/files/*
```

Use ShellCheck 0.11.0, the version that the workflow pins as an image. An older one names other findings and fails. Run it
without `-S warning`: the workflow fails on every finding.


What else runs without a server, all of it also in `.github/workflows/ci.yml`:

| Command | Covers |
|---|---|
| `python3 -m unittest discover bootstrap/roles/audit/tests` | The program `fleet-audit` |
| `python3 -m unittest discover bootstrap/roles/firewall/tests` | The undo tool, in a namespace with its own `/etc` and `/var/lib` of a fixed size, and stand-ins for systemd, UFW, the clocks and Proxmox: a full disk, a damaged state, the deadline, the tries, a run that is stuck, programs and locks that hang, SSH settings that do not start, and which role may confirm. It shows nothing about the real firewall. Needs `unshare` for a normal user, or root |
| `python3 -m unittest discover bootstrap/roles/fleet_app/tests` | The `fleet` program, and three parts of the installer: the check for an older clone, the ports, and the options for one run. Needs only Python and bash |
| `scripts/test-bootstrap.sh debian:13` | The roles `base`, `user`, `sshd` and `audit` in a container, and that a repeated run changes nothing. See "Releases, updates and backups" |

**No automated test** covers the rest of `install.sh` or the other roles: `tailscale`, `firewall`, `docker`, `lockdown`, `dokploy_panel`,
`dokploy_remote`, and the tasks of `fleet_app`. They are tested on real servers only.
The two playbooks bring in every role. The scripts of the roles have no file ending, so a search for `*.sh` misses them.
Not checked: `before.init.j2` and `after.init.j2` of the firewall role, because they are templates.

The pinned ansible-core runs on Python 3.12 to 3.14 only. On 3.15 it stops with `module 'dataclasses' has no attribute
'_is_type'`. `uv venv --python 3.13 .venv` helps.

### fleet-audit

```
python3 -m unittest discover bootstrap/roles/audit/tests
```

Needs only Python. `samples/` holds output recorded on each supported system, with example addresses. When a system is
added or its output changes, record it again with the commands that `fleet-audit` runs, and replace every real address.
Example addresses count as `reserved`, never `public`, so scopes are tested separately.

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

- **Second run:** the same command must ask nothing and report `changed=0`. Do it once more after a restart, on a virtual machine that Proxmox
  made with cloud-init: its settings have `manage_etc_hosts: true`, and `/etc/hosts` must keep the full name.
- **Without `--machine-only`:** a later run must say that it uses it again, and not start `central.yml`.
- **Dropped connection:** kill the local `ssh` processes during "Upgrade all packages", and separately
  `install.sh` itself. The same command attaches again.
- **Failure:** put a wrong `fleet_timezone` in `/etc/fleet/bootstrap.yml`, run, correct it, run again.
  The first run changes nothing. After the second, `timedatectl` says `Etc/UTC`, and `date` in the `web` container has the
  time of `fleet_timezone`.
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
- **Bots:** set `MaxStartups 1:100:1` on the new machine, and let another machine open port 22 for 6 seconds at a time with a
  pause of 2 seconds. The run must say that a connection ended before a login, and still finish.
- **`-p`:** start with `Port 2222`, and drop the connection after the `sshd` role. It must reconnect within a minute.
- **sudo with a password:** make a user in the group `sudo` with a password and a key, then remove root's key. Run once on
  a terminal and once with `--yes --sudo-password-file`. Use a password with spaces, quotes, `$` and a backslash, and also
  an admin user that is the first login user. The second run must not ask. Repeat the dropped connection and a restart.
  While it runs, search the command line and environment of every process on both sides for the password, and afterwards
  the journal, `/etc`, `/var`, `/opt`, `/tmp`, the installer's output and its state folder. A wrong password must leave
  no more than one `authentication failure` in the journal and no `/opt/fleet-bootstrap`. Test Ubuntu 26.04 too, because
  it has sudo-rs. Press Ctrl-C at the question with bash 3.2: the terminal must show what is typed again.
- **Other ports:** a new central machine with `--fleet-ssh-port 5922`. Then change `fleet_ssh_port`, `fleet_app_serve_port` and
  `fleet_dokploy_panel_serve_port` in `/etc/fleet/bootstrap.yml` and run again. The installer must log in on the new port, and the old
  ones must be closed from outside and on the tailnet. The run after it: `changed=0`. Do both once more after `--lockdown`.
- **A port that cannot work:** 22, 70000 and 8443 as `--fleet-ssh-port` and in the file. Both stop before "Copying bootstrap/". A
  playbook with `-e fleet_ssh_port=22` stops with `changed=0`, with and without `--tags`.
- **A first login user that stays:** start as a user with sudo who is neither root nor the admin user. The end must name that user.
  Log in as the admin user, run the command it prints, and see that the first user is refused on every port, gets
  no shell with Tailscale SSH, and that the next run does not mention it. Keep a session of the admin user open meanwhile.
- **The Tailscale address:** the same command with `root@<tailscale-ip>` on a central machine must end with "Done".
- **Preview:** `ansible-playbook -i hosts.yml machine.yml --check --diff` must reach the end, both on a new machine
  and on a finished one.
- **Names in the containers:** a central machine at a provider that Tailscale does not recognize, such as on Proxmox, in a tailnet
  without a global nameserver. Once with `systemd-resolved`, which shows the fault, and once without it. Both must end with
  "Done", and `getent hosts ghcr.io` must work in the `worker` container. DigitalOcean cannot show this fault: see
  "Role: fleet_app" in `docs/bootstrap.md`.
- **bash 3.2:** run `install.sh` with the bash from the `bash:3.2` image, which is what macOS has.
- **Questions:** wrap the command in `script -qec "..." transcript` and pipe the answers in, because the console
  password is only shown on a terminal.

Do refused-login checks last. `fail2ban` bans the tester for 30 minutes on both ports. A rebuild also ends that.

### Lockdown

5822 here is the default of `fleet_ssh_port`. Needs a new VM set up by the installer and joined to the tailnet, and a
second VM that has IPv6 to look from outside. Save checksums of `/etc/ufw` and `/etc/ssh`, with names, owners and modes,
before each test and compare them after it.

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
| A rule for 5822 in `/etc/ufw/before6.rules` before `--lockdown`, also with `-i` and the public interface | Fails, names the rule, and is undone at once |
| The same rule in `before6.rules` or `before.rules` without a reload | Fails, and names the rule, the file and that the next start loads it. Without the check, a restart opens the port |
| A unit that runs `sshd -D -f /etc/ssh/second.conf` with `Port 2322`, enabled and not started | Fails, and names the unit and the port |
| A socket on 443 that starts `systemd-socket-proxyd 127.0.0.1:5822`, with 443 open in UFW | Fails and names 443. |
| Debian: `ssh.service` off and `ssh.socket` on, then `--lockdown` and a restart | Confirmed. The socket listens on 5822 alone, also after the restart. `fleet-restore-ssh` brings 22 back |
| Fill `/` to 0 bytes before `--lockdown` | Refused, nothing changed |
| Fill `/` to 0 bytes with `tailscaled` stopped: after the undo is armed, while it runs, and before a restart | SSH answers on the public address by the deadline, and `last_run` says `restored` |
| `fleet-restore-ssh` with 0 bytes free | Public SSH is back |
| Change one byte below `/var/lib/fleet/rollback/saved/files`, then wait | SSH answers, nothing is deleted, `last_run` says `damaged` |
| The same with `ufw insert 1 deny proto tcp to any port 22,5822` | SSH answers for good, and Fleet's rules come first |
| The same with a `DROP` for these ports in `before.rules`, or `iptables -I INPUT ... -j REJECT` | SSH answers through the rules in memory, still armed, the rule is named. Done by itself once the rule is gone |
| `systemctl daemon-reload` every 10 seconds during the wait | Undone by the same deadline |
| Set the clock 2 hours ahead, and back | Undone at once, and by the same deadline |
| `ListenStream=443` in `/etc/systemd/system/ssh.socket.d/`, and `Port 443` in `sshd_config.d`, before `--lockdown` | Turned off and named, on every system |
| Kill `ufw-init start` in the middle of `ufw reload` | The guard stays, nothing new opens. `ufw --force enable` or a restart takes it down |
| `ENABLED=no` in `ufw.conf` with the rules loaded, then the firewall role | Changed, and `ENABLED=yes` again |
| `fleet_lockdown_reboot: false` | Confirmed without a restart |
| A container on `-p 8080:80` | Closed from outside on IPv4 and IPv6, open on the tailnet |

Trigger the sabotage from a unit started with `systemd-run`, because a login may be what the test cuts off.

### dokploy_panel, dokploy_remote and fleet_app

Needs a central machine with 4 GB and a second machine with 2 GB, both on the tailnet, with UFW, the `DOCKER-USER` rules
and Docker in place. IPv6 is polled from the second machine if the workstation has none. In `bootstrap/`:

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
| Open `/` on port 8443, with and without a forged `Tailscale-User-Login` | 200 both times for the owner. 401 from a tagged machine |
| From a container on `dokploy-network`, open Fleet by container address, name, gateway and host address, with the owner's login in the header | No connection. A container on `fleet-private` connects and gets 401 |
| From a container on `dokploy-network` and on the default bridge: `ssh-keyscan` a server on the tailnet, on IPv4 and IPv6. Again after a restart of `tailscaled`, of Docker, of UFW and of the machine, and after `tailscale up` | No connection each time, and the drop rule in `iptables -t mangle -nvL fleet-tailnet` counts. From the machine itself it connects, as proof that the test works |
| Restart both machines | All of the above still holds |
| Register the second machine through the API and read `server.validate` | Docker, Swarm, network, Traefik and tools present, with the versions of the role |


### Releases, updates and backups

The unit tests cover the decisions of the updater (`python3 -m unittest discover bootstrap/roles/fleet_app/tests`), and
`pnpm test:e2e` plays the updater while a browser watches. The rest needs a central machine and a registry.

**A test release differs from a real one in this:** a key pair signs it instead of the workflow's certificate, there is no
entry in Sigstore's public log, and the files come from a web server instead of GitHub. Set `fleet_releases_address`,
`fleet_release_list_address`, `fleet_image_name` and `fleet_release_public_key` in `/etc/fleet/bootstrap.yml`. Everything
else is the same code. Never sign a test with cosign's defaults, because that writes to the public log. Use
`--signing-config` with an empty configuration.

| Test | Expected |
|---|---|
| The button, with the page open | New version, the page connects again, every row is still there |
| A release whose migration deletes rows and that then does not start | Undone with the reason, all rows are back |
| Unsigned release, signed with another key, one byte changed, image without a signature, image changed in the registry | Refused, Fleet keeps running |
| In the request file: a path, `;` and `$()`, 1 MB, nothing, a link, a pipe, a folder | Ignored, nothing of it in the log, and the file is gone. A link to nothing starts nothing and stays |
| Go back | Old version and old rows |
| Restart the machine by force while the new version is watched | Undone at boot |
| `systemctl kill --kill-whom=all -s KILL fleet-updater`, and in another run `echo b > /proc/sysrq-trigger`, as soon as `update.json` says `starting` and a container of Fleet is missing or `created`. Many times, because the moment is short | Undone, both containers run, every row is there, `fleet status` ends with 0 |
| The same with the updater of 0.1.2, and the new one put in its place right before the cut. Only the old one leaves a container named `<hex>_fleet-*` during an update | The same |
| `docker stop fleet-worker-1`, then `systemctl restart fleet-updater` | `fleet status` names this command before, and ends with 0 after |
| `echo b > /proc/sysrq-trigger` as soon as `update.json` says `backing_up`, **without `sync` before it**, then the same update again | Installed. The images have their files: `find /app -type f -size 0` in them does not find nearly all of `/app`. With a `sync` in the test, a missing `os.sync()` in the updater is not noticed |
| The same during `docker pull` | The second try can fail. `docker image prune --all --force` repairs it |
| `fleet restore` | The rows of the backup, and a copy of what was there before |
| Role again | `changed=0` |
| `install.sh` from an older clone | Stops before "Copying bootstrap/". The checksums of `/usr/local/sbin/fleet`, `/etc/fleet/updater.json`, `state.json` and `/opt/fleet-bootstrap/source` are the same as before |
| The same with `--allow-downgrade`, tables unchanged | The older version runs with every row, and there is a `before-go-back` backup. Again without the option: `changed=0` |
| The same, when the newer version changed the tables | Undone, all rows are back. The command from the error, with a backup from before the update, then installs the older version |
| `install.sh --build`, twice | Second time `changed=0` |
| The same with `fleet_build: false` in `/etc/fleet/bootstrap.yml` and a changed commit | The new images run |
| Delete `/opt/fleet/compose.yaml`, then run | `changed=1`, the file is back, same container start times. Then `changed=0` |

**A full disk** needs a real machine too. Use a disposable one: Docker and the system also suffer.

- Fill it with `fallocate`, then with `dd` until not one byte fits. ext4 keeps 5 % for root, so filling it as an ordinary
  user is another case than filling it as root. Test both.
- The system frees some space during a restart. To have none when Docker starts, fill the disk in a service with
  `Before=fleet-reserve.service`.

| Test | Expected |
|---|---|
| Full while Fleet runs | Every page loads with the notice. Saving gives the plain message. After space is free, saving works and the containers were not restarted |
| Restart of the machine with a full disk | The same, from a copy of the database |
| Update, Go back, `fleet restore`, `fleet backup` on a full disk | Refused, the containers were not restarted |
| Full in the middle of an update, several times and in each phase | Fleet runs, every row is there, and the same update works when there is space |

`scripts/test-bootstrap.sh debian:13` runs the roles that need no tailnet in a container with systemd. The container is
privileged, so run it on a disposable machine. GitHub Actions runs it for each supported system. To check the workflows:

```
docker run --rm --volume "$PWD:/repository:ro" --workdir /repository rhysd/actionlint:1.7.12
```

### fleet-audit on a VM

The unit tests did not find that UFW was reported as active after `ufw disable`, so repeat these on a real machine:

- Save the output, change one thing, and compare: `ufw disable`, a user in `sudo`, a key, a settings file for SSH that
  sorts before `00-fleet.conf`, a program on the public address, a container on `0.0.0.0`, a `nat` redirect, a folder in
  place of `authorized_keys`, Docker stopped.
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
- **With a run that is stuck:** the same, then `fleet-rollback extend 2 &`, and `kill -STOP` it as soon as `flock -n /run/fleet-rollback.lock true` fails.
  SSH answers by the deadline. Also with a program that keeps `/run/ufw.lock` (`lockf`).
- Without a second machine that has IPv6, a network namespace joined to the machine by a `veth` pair can stand in for
  an outside IPv6 client. It passes the same rules, but does not test the provider's network.
- Run the role in both ways: from another machine, and on the machine itself with `-c local`. They confirm differently.
