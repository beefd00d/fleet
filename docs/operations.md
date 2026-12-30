# Fleet: Operations

| | |
|---|---|
| Version | 0.18.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-30 17:46 CST |

How `bootstrap/` works is in `docs/bootstrap.md`, and why the update button is safe in `docs/security.md`.

## The `fleet` command

On the central machine, with `sudo`:

| Command | Does |
|---|---|
| `fleet status` | Version, containers, free space, last backup, last change of the version, and problems. Exit code 1 when there is one |
| `fleet backup` | Makes a backup now, while Fleet runs. Prints where it is |
| `fleet restore <file>` | Goes back to a backup. `<file>` is a file name in the folder of backups, or the path of a copy from elsewhere |

Every command ends with exit code 0, or 1 with `Error: ...` when it failed. `status` lists `Problem: ...` lines instead, and a
command that you stop says "It was stopped by hand." A change that ends because the machine shuts down says that instead. Wrong arguments and a missing `sudo` give 2. `install`,
`install-built`, `handle-request` and `make-room` also exist, for the role and the service. The only one you may need yourself is
`fleet install` with `--backup`: see "Downgrading". `fleet install` with an older version than the installed one is refused with exit
code 1 and changes nothing, unless `--allow-downgrade` is given. The role adds `--keep-newer`, which keeps the newer version and only uses
changed settings.

**`sudo systemctl restart fleet-updater` puts Fleet in order.** It undoes a change that was cut off, removes containers that are stopped,
damaged or left over, and starts Fleet. It changes nothing when Fleet works, and fails with the reason when it cannot repair it, such as when the backup of the change is gone. The
same happens at every start of the machine and whenever the updater runs, so **a Fleet that you stopped by hand runs again after that**.

`journalctl -u fleet-updater` has every update, also refused ones. `docker compose --project-directory /opt/fleet logs`
has the app's log.

### What can run at the same time

All commands except `status` take one lock, `/var/lib/fleet/updater/lock`. So does the update button. A second one waits
without a message until the first has finished, then runs.

| While this runs | Fleet | Jobs and scheduled tasks | Back up now | `fleet backup`, `fleet restore`, `install.sh` |
|---|---|---|---|---|
| `fleet backup` | Runs | Go on | Works | Wait |
| Update or Go back, during the download | Runs | None starts. A running task goes on. If a job was running before `install.sh` was started, the update is refused after the download | Works | Wait |
| Update, Go back or restore, after that | Stopped, then watched for 2 minutes | None starts. A task that was running is cut off | Only while Fleet runs. What it saves is lost if the change is undone, but the file stays | Wait |

- **Back up now** and the nightly backup are made by the app and do not take the lock.
- `fleet restore` is refused while a job runs, and so is an update. A scheduled task does not stop them.
- If the button is pressed while the lock is held for over a minute, the page says that the updater did not react, and
  nothing is installed. Press it again later.

## Updating

Fleet looks for a new release once a day. **Settings > Updates** shows what changed. **Update Fleet** then:

1. stops new jobs and scheduled tasks. The button is off while a job is running.
2. downloads the release and checks its signatures. Until here Fleet keeps running, and a refusal changes nothing.
3. stops Fleet, makes a backup, starts the new version and watches it for 2 minutes.
4. puts back the old version **and the backup** when that fails, and says why on the page.

Fleet is away for a few seconds. The page connects again by itself.

A release marked **Also changes this machine's setup** needs one more step, in your clone of Fleet. Which command
depends on the workstation:

| Workstation | Command |
|---|---|
| The one that set the machine up. `<ip>` is the address from then, also when public SSH is closed | `git pull && ./bootstrap/install.sh root@<ip>` |
| Another one on the tailnet. `<user>` is your user on the machine | `git pull && ./bootstrap/install.sh --admin-user <user> root@<Tailscale address>` |

The other workstation needs an SSH key that the machine accepts, asks once whether you trust the machine, and needs `--fleet-ssh-port` if the SSH port is not 5822. With the public
address of a machine whose public SSH is closed it gives up after 3 to 4 minutes. Why: "Coming back from another workstation" in
`docs/bootstrap.md`.

**Without the button,** the same commands work: they install the release named in `bootstrap/VERSION` if that is newer. From
a clone with an older version it stops before it changes anything: see "Downgrading".

## Going back

**Go back** on the same page returns to the version from before, for 7 days after an update. The database goes back too,
so what was changed in Fleet since the update is lost. A backup of that is made first, as `before-go-back-<time>.sqlite`.
There is one step back only, and none after `--build`.

## Downgrading

**Use Go back if you can.** It knows the right backup. This is for when it is not offered, or when the machine's setup must
go back too.

`install.sh` compares `bootstrap/VERSION` of its clone with two versions on the machine: the one that runs, and the one of the
last setup. If the clone is older than either, it stops, names both versions, and the machine stays as it was. This also
goes for `--lockdown`. A newer `fleet_version` in the settings counts as the clone's when it is compared with what runs. After **Go back**, the setup can be newer than what runs, so an old clone is stopped then too. To
go on:

```
git checkout vX.Y.Z && ./bootstrap/install.sh --allow-downgrade root@<ip>
```

1. The roles, the settings and the `fleet` program of the older version replace the newer ones. Packages and Docker are not
   downgraded, and what only the newer setup added stays.
2. Fleet stops, a `before-go-back` backup is made, and the older release starts **with the present data**. It is watched for 2
   minutes.
3. If it does not work, the newer release and its data are put back, and the run ends with an error. The machine then has the
   older setup and the newer Fleet. Do one of the two below, or run `install.sh` from the newer clone to repair that.

**An older Fleet refuses a database whose tables a newer one has changed.** The error then says "made by a newer or
different version of Fleet". It needs a backup that the older version made, such as `before-update` or `before-migration`
from the day of the update. On the machine:

```
sudo ls /var/lib/fleet/app/data/backups
sudo fleet install X.Y.Z --allow-downgrade --backup <file>
```

- **What was changed in Fleet since that backup is lost.** It is still in the new `before-go-back` backup, which only the newer
  version can read.
- Give the file name only. A path, an empty name, a missing file and a `damaged` copy are refused before Fleet stops.
- **`fleet restore` does not replace this step.** It keeps the version, and the newer Fleet changes the tables of the old backup as
  soon as it starts.
- Backups are deleted after 14 days. For an older one, put your copy into that folder under a name of the same form, owned by user 1000
  (`sudo chown 1000:1000`). Only `fleet restore` takes a path.
- There is no Go back after a downgrade. To return, use the button or `install.sh` from the newer clone.
- With `--build`, the older source is built and installed in the same way, but the backup is named `before-update`, and `--backup`
  works only for a release.
- If the newer release needs a setting that the older setup does not write, putting it back fails and Fleet stays stopped.
  `install.sh` from the newer clone repairs that, with the data from before.
- **A clone from before this check existed does not stop.** The check is in the clone, not on the machine.

## Backups

Everything is in `/var/lib/fleet/app/data` on the machine (`/data` in the containers): `fleet.sqlite`, `backups/`, and
`dbip-city-lite.mmdb`, which is not in the backups. The worker downloads it again when it is missing or damaged at its start.

| File name starts with | Made |
|---|---|
| `scheduled` | Every night at 02:30, in the timezone `fleet_timezone` of `/etc/fleet/bootstrap.yml` |
| `manual` | With **Back up now** in Settings > Backups, or `sudo fleet backup` |
| `before-update`, `before-go-back`, `before-restore` | By the updater, after Fleet has stopped |
| `before-undo` | By the updater, before it undoes a change that was cut off. Has what was saved since then |
| `from-elsewhere` | By `fleet restore`, from a copy that was given with its path |
| `damaged` | Instead of the one before a restore or undo, when the database cannot be read. For a rescue by hand. `fleet restore` refuses it, because the newest changes can be missing |
| `before-migration` | By `web`, before it changes the tables of an older database |

- **A copy gets its name only when it is complete and checked.** One that was cut off ends in `.unfinished`, is not in the list,
  and is removed by a nightly backup after a day.
- Every copy but `from-elsewhere` is made with SQLite's own backup. That one is copied as it is, and before the copy `fleet` checks only that it is a database of Fleet. Never copy `fleet.sqlite` alone while Fleet runs: the newest
  changes are in `fleet.sqlite-wal`.
- **Copies older than 14 days are removed after the nightly backup,** and only after it worked. This covers every kind in
  the table, and any other file named `<small letters and hyphens>-<time>.sqlite`. The age comes from the time in the name, not
  from the date of the file. Files with other names stay. So do folders and links, which are not listed either.
- **The time in a name is UTC,** so the backup of 02:30 in Chicago has `T08-30` in winter. The Backups page shows
  `fleet_timezone`.
- **They are on the same disk as Fleet.** They help after a mistake or a bad update, not after a lost disk. Point restic
  at `/var/lib/fleet/app/data/backups`.
- A backup that was missed while the machine was off is made when Fleet starts.

### Restoring

```
sudo ls /var/lib/fleet/app/data/backups
sudo fleet restore scheduled-2026-12-29T08-30-00.000Z.sqlite
```

Give the name of a file in that folder, or the path of a copy from elsewhere. `fleet` first looks whether the file is there and is a database
of Fleet. Only then Fleet stops, saves the present database, checks the backup as a whole and starts with it. It is watched for 2 minutes. If the backup is damaged or Fleet does not work with it, that is undone. A backup from an older
version is migrated at the start. One from a newer version is undone when that version had changed the tables, and works
otherwise. The installed version stays the same. What exactly is checked is under "The database command" in
`docs/architecture.md`.

**A copy from elsewhere,** such as from restic, can have any name, folder and owner: `sudo fleet restore ./my-copy.sqlite`. A path has a
`/` in it. `fleet` first copies the file into the folder as `from-elsewhere-<time of now>.sqlite`, which is kept for 14 days,
and leaves the original as it is. It takes no link, nothing that is not a database of Fleet, and no database with a `-wal` file beside it, whose newest
changes would be lost. The app owns that folder, so `fleet` writes through the opened folder and
follows no link in it. When the restore fails, it removes the copy again, unless an undo is still open that needs it.

**On a new machine:** install Fleet there first, then do the same. This has not been tested as a whole. The spec's
`install.sh --restore` does not exist yet.

## A full disk

Fleet can be read with no byte free, also after a restart of the machine. Nothing can be saved until there is space.

| | While the disk is full |
|---|---|
| Pages | Work, with a notice at the top. The notice first appears below 3 GB of free space |
| Saving, Back up now | "The disk of the central machine is full, so nothing was saved" |
| Jobs and scheduled tasks | None starts while a backup would not fit. The worker continues by itself when there is space |
| Update, Go back, `fleet restore`, `fleet backup` | Refused before Fleet is stopped, with the space that they need |
| A change during which the disk becomes full | Undone. The page may get the result only when there is space |

**Free some space, and everything goes on by itself,** within a minute or two. `sudo fleet status` shows the free space. To
find what is large: `sudo du -xh --max-depth=2 / | sort -h | tail`. Often it is Docker: `sudo docker system df`.

**Fleet never deletes a backup to make space.** They are in `/var/lib/fleet/app/data/backups`, and you can delete old ones.

What does not work:

- **Many restarts of the machine on a full disk.** Each can use up 64 of the 256 MB that are kept for it. After about four,
  Docker does not start until there is space.
- **A program that writes without a pause** takes the space that Fleet needs to start its containers. If that happens in the
  middle of an update, or before the machine starts, Fleet can stay stopped until there is space. The updater tries again
  every 30 seconds.
- **A change that was cut off,** such as by a power failure, is not undone while the disk is too full for a backup and Fleet
  answers. It is undone when there is space, and what was saved since the change began is then in the `before-undo` backup.
  So free space soon. If the updater never saw Fleet answer since then, it undoes the change at once and says on the page
  that nothing could be kept.

## When something is wrong

| Seen | Meaning |
|---|---|
| "The updater on the machine did not react" | `systemctl status fleet-updater.path`. Run `install.sh` again to repair it |
| "The signature ... was not accepted" | The release was not made by the repository's release workflow, or was changed. **Do not work around it** |
| "This release needs changes to the machine's setup first" | It has a setting this machine does not know. Run `install.sh` from a new clone |
| "is for another version, repository or version of the updater" | The updater is too old for it, or the wrong repository. The same |
| "does not keep running", "was not healthy" | The new version fails. The page has the last error from its log. Fleet runs the old version |
| "Putting back ... failed too" | Fleet was not healthy in time with the old version either. `sudo fleet status`, then the log of `web`. The old version and its data are back, so restore another backup or install a release with the fix. If putting them back was itself what failed, the message ends with "The updater tries again by itself": it does so twice, 30 seconds apart. After that, repair what the message names and run `sudo systemctl restart fleet-updater`. After a full disk the updater goes on until it works |
| "Fleet is not started completely", "Docker did not start ..." | A container of Fleet is stopped, damaged or left over from a change that was cut off. `sudo systemctl restart fleet-updater` makes it again. The data is not in the containers |
| "Docker cannot remove ..." | Docker holds on to a damaged container. Restart the machine. The updater then goes on by itself |
| "Putting back ... failed too: Fleet was not healthy after 120 seconds. its log has no reason", "container is marked for removal and cannot be started", or "RWLayer of container ... is unexpectedly nil", on a machine that was last set up with 0.1.2 or older | A fault of the older updater, when it was killed or the power failed in the second in which the containers were replaced. Restarting its service does not help. See "Repairing Fleet with an older updater" |
| "The disk of this machine is too full", "The disk of the central machine is full" | Free some space: see "A full disk" |
| "Removing the container ... It is made again" in the log | Nothing to do. This is part of every change. It also repairs a container that Docker lost track of on a full disk |
| The machine lost power during an update | Nothing to do, with an updater of 0.1.3 or newer. It undoes the change at the next start, in whatever state the containers are. With an older one, look at `sudo fleet status` and see "Repairing Fleet with an older updater". During the download nothing had changed yet, so the page only says that it was cut off, and you can try again. If that fails too, see the next row |
| After a power failure during the download, the same update fails with "docker pull failed: failed to prepare extraction snapshot", or is undone with "its log has no reason" | Docker kept half of the image and does not download it again. `sudo docker image prune --all --force`, then press the button again. It removes every image that no container uses, on the whole machine. Go back then downloads its images again, while Fleet is stopped. **Go back to a version made with `--build` no longer works after it**, because no registry has those images |
| "its backup ... is gone", or "Putting back ... failed too: ... The backup ... is damaged" | The change that was cut off cannot be undone with its own backup, and every other command stops there. Choose another: `sudo fleet restore <file>`. It puts back the old version with that one. Until a backup works, Fleet can stay stopped, so choose again if that one is damaged too. What was in Fleet is saved first as `before-undo` |
| The updater was killed during an update, such as when memory ran out | Nothing to do, with an updater of 0.1.3 or newer. It starts again after 30 seconds and undoes the update. With an older one, look at `sudo fleet status` and see "Repairing Fleet with an older updater". If it was still downloading, nothing had changed: press the button again. When `install.sh` or `fleet restore` was killed instead, nothing starts by itself: `sudo systemctl restart fleet-updater` undoes what they began |
| "this clone has Fleet ..., which is older than" | `git pull` in the clone. To install the older version on purpose: "Downgrading" |
| "cannot tell which version of Fleet is on the machine", "its version is not known", or a `from_json` error of the role | `/etc/fleet/updater.json` or `/var/lib/fleet/updater/state.json` is missing or damaged, so an old clone cannot be told from a new one. See "The updater's files are damaged" |
| "A job is running" from `install.sh` or `fleet restore` | Wait for the job. Stopping Fleet would cut it off. If the job hangs: `docker compose --project-directory /opt/fleet stop worker`, then try again |
| `Settings are missing or wrong` in the log | Names the setting, never its value. See `.env.example` |
| `migrations were skipped` | The new version has a migration dated before one that is applied. A mistake in the release |
| `rows that refer to missing rows` | The database is damaged. Restore a backup |
| `A server function failed` | Has the reason that the browser does not show |
| `Refused a request`, `untrusted_proxy` | The request did not come through Tailscale Serve, or `FLEET_TRUSTED_PROXIES` is wrong |
| `The location database cannot be used` | "Detected from IP" does not work, and locations are chosen by hand. Look for `could not be downloaded` in the log of `worker` |
| Nothing after the start of `worker` | It waits for `web` to create or migrate the database |

### Repairing Fleet with an older updater

For a machine that was last set up with 0.1.2 or older (`setupVersion` in `/etc/fleet/updater.json`). The button does not replace the
updater, only `install.sh` does. After a kill or a power failure in the second in which the containers were replaced, one of them can stay
stopped, and the page then says "... is being put back" for ever or does not answer. `sudo fleet status` names the version. The data is
back already or will be put back.

**Run the setup again from a newer clone.** That replaces the updater and repairs Fleet. The command is under "Updating".

Or on the machine, with the version that `sudo fleet status` shows, and not while it says that a change is running:

```
sudo docker ps --all --quiet --filter label=com.docker.compose.project=fleet | xargs sudo docker rm --force
sudo systemctl restart fleet-updater
sudo fleet install <version>
```

- The first line removes every container of Fleet. They hold no data. The other two undo what is still open and make them again.
- The last line alone can fail with "container is marked for removal and cannot be started" or "RWLayer of
  container ... is unexpectedly nil": Docker kept a container that nothing can start. With the older updater, a
  restart of the machine does not repair it.
- Do not look for that container by its state. It can be `dead`, but also `exited` or `created`, and its name can begin with letters
  and digits, as in `<hex>_fleet-worker-1`.

### The updater's files are damaged

Without `state.json` the updater takes the machine for one without Fleet: it installs without a backup and cannot undo that.
So first find out which version ran, and make the backup by hand:

```
sudo cat /var/lib/fleet/app/status/installed.json /etc/fleet/updater.json
sudo fleet backup
```

`version` in the first file is what ran. `setupVersion` in the second is the version of the last setup. Take a clone with the
higher of the two, delete the damaged file, and run `./bootstrap/install.sh --allow-downgrade root@<ip>` from it. The option
is needed only because nothing can be compared. The run writes the missing file again. There is no Go back afterwards.

**Do not edit `/opt/fleet/compose.yaml` or `/opt/fleet/.env`.** Each update replaces both. Settings are in
`/etc/fleet/bootstrap.yml` and take effect with the next run of `install.sh`.

## Making a release

1. Write `releases/X.Y.Z.md` with the headings `## What changed` and `## To do by hand`, and one line
   `Machine setup: changed` or `Machine setup: unchanged`. It is `changed` when anything in `bootstrap/` must run again on
   existing machines. The owner reads this text in Fleet, so write it in plain language.
2. Set the version in `package.json` and in `bootstrap/VERSION`. A test compares them.
3. `node scripts/release.mjs check vX.Y.Z`, merge to `master`, then push the tag `vX.Y.Z`.

`.github/workflows/release.yml` tests, builds, signs and publishes it. The release appears last, with its files, so Fleet
never sees half of one. **Never move a tag or replace a file of a release:** delete it and use the next number.

- A new setting in `compose.yaml` that has no default stops the button on every existing machine, on purpose. Give it a
  default, or mark the release with `Machine setup: changed` and expect owners to run `install.sh` first.
- Change `RELEASE_FORMAT` in the `fleet` program and `releaseFormat` in `scripts/release.mjs` together. Older updaters
  then refuse such a release.
- The button does not replace the `fleet` program. A release that changes it needs `Machine setup: changed`. What must fit
  together until then, and after Go back: "When the updater and the images have different versions" in `docs/architecture.md`.

## Opening Fleet and the Dokploy panel

From a device on the tailnet, with the central machine's own name:

| What | Address |
|---|---|
| Fleet | `https://atlas.<tailnet>.ts.net:8443` |
| Dokploy panel | `https://atlas.<tailnet>.ts.net:8444` |

With HTTPS off for the tailnet, both are `http://` on the same ports. Turn it on at
`https://login.tailscale.com/admin/dns`, then run the `dokploy_panel` and `fleet_app` roles again.

**Create the Dokploy admin account right after the installation.** Until then, any device that the Tailscale policy
lets through to the machine can do it. The panel also answers on port 3000 over the tailnet.

`tailscale serve status` on the machine shows what is published.

## Closing public SSH

From the workstation that set the machine up, on the tailnet:

```
./bootstrap/install.sh --lockdown atlas
```

It asks nothing, takes about 2 minutes and restarts the machine once. For a machine in use, set
`fleet_lockdown_reboot: false` in `/etc/fleet/bootstrap.yml` on it first. Afterwards:

| Way in | Command |
|---|---|
| Tailscale SSH | `ssh alex@atlas` |
| Normal SSH server, with your key | `ssh -p 5822 alex@atlas` |

5822 here and below is the default of `fleet_ssh_port`. The Serve ports above can be changed too: see "Another SSH port" and
"Publishing on the tailnet" in `docs/bootstrap.md`.

## Locked out

**During a lockdown:** wait. The machine opens public SSH again by itself within 5 minutes after the change, or after its
restart. When it does not come back on the tailnet after the restart, or the installer was cut off while it made the
change, it is at the latest 15 minutes after that. Then log in as before, with `ssh -p 5822 alex@<ip>`. This works with a
full disk too, and a few seconds later when another program on the machine hangs.

**Later, when Tailscale does not work:** open the provider's console, log in as your user with the console password, and
run:

```
sudo fleet-restore-ssh
```

It needs no network and no free disk space. SSH answers on the public address again, on 22 and 5822, with your key. The
firewall is as it was before the first lockdown, so UFW rules added since then are gone. When it says that the saved
settings are damaged, SSH is open and everything else is as it was. When it says "remove it" and shows a rule, SSH is
open until the next restart only: remove that rule, and the machine finishes by itself. Repair Tailscale, run `install.sh` again for that
machine, because newer rules of Fleet are gone too, and then run `--lockdown` again.

Without a console password, start the machine in the provider's rescue system and set one for your user. **Set it
before you need it:** `sudo passwd <user>`. The installer shows one only once.

## New connections fail after a firewall reload

If `ufw reload` was cut off, a guard keeps the machine closed: no new connections from the internet, except SSH before
lockdown. The tailnet still works. Log in over it and load the rules again:

```
sudo ufw --force enable && sudo ufw reload
```

Do this before the next restart. UFW can be marked as off at that point, and the machine would then start with every
port open. Running the setup again does the same.

## Never do this on a machine with Dokploy

- **Do not run Dokploy's install script**, `curl ... dokploy.com/install.sh | sh`, not even to repair or update.
  It removes the Docker Swarm first, and with it Dokploy's services and secrets.
- **Do not run `docker swarm leave`.** The same happens.

To repair Dokploy, run the role: `--tags dokploy_panel`. It creates what is missing and changes nothing else.

## Dokploy is stopped

`sudo docker service ls` shows `0/0` when it was stopped on purpose. The role does not start it again:

```
sudo docker service scale dokploy-postgres=1 dokploy=1
```

## Updating Dokploy

The role does not update an installed Dokploy. It only says that the version differs. Nothing in Fleet has tested an
update yet. Use the panel's own update button, after a backup of its database.

## Dokploy lost its Swarm

The role stops with this message when the volume `dokploy-postgres` exists but the Swarm secrets do not. The secrets
cannot be recovered from the machine: one is the database password, the other encrypts sign-in data.

- **The data does not matter:** remove the volume with `sudo docker volume rm dokploy-postgres` and run the role. This
  deletes every project, server and setting in Dokploy. Running apps on other machines keep running.
- **The data matters:** keep the volume and restore by hand. This has not been tested.
