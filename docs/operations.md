# Fleet: Operations

| | |
|---|---|
| Version | 0.62.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2027-01-02 10:06 CST |

How `bootstrap/` works is in `docs/bootstrap.md`, and why the update button is safe in `docs/security.md`.

## The `fleet` command

On the Fleet host, with `sudo`:

| Command | Does |
|---|---|
| `fleet status` | Version, containers, free space, last backup, last change of the version, and problems. Exit code 1 when there is one |
| `fleet backup` | Makes a backup now, while Fleet runs, and then one of Pulse where that is installed. Prints where they are |
| `fleet restore <file>` | Goes back to a backup. `<file>` is a file name in the folder of backups, or the path of a copy from elsewhere. **A name that ends in `.tar.gz` is a backup of Pulse,** and only Pulse is restored |

Every command ends with exit code 0, or 1 with `Error: ...` when it failed. `status` lists `Problem: ...` lines instead, and a
command that you stop says "It was stopped by hand." A change that ends because the machine shuts down says that instead. Wrong arguments and a missing `sudo` give 2. `install`,
`install-built`, `handle-request` and `make-room` also exist, for the role and the service. The only one you may need yourself is
`fleet install` with `--backup`: see "Downgrading". `fleet install` with an older version than the installed one is refused with exit
code 1 and changes nothing, unless `--allow-downgrade` is given. The role adds `--keep-newer`, which keeps the newer version and only uses
changed settings.

**`sudo systemctl restart fleet-updater` puts Fleet in order.** It undoes a change that was cut off, removes containers that are stopped,
damaged or left over, and starts Fleet. It changes nothing when Fleet works, and fails with the reason when it cannot repair it, such as when the backup of the change is gone. The
same happens at every start of the machine and whenever the updater runs, so **a Fleet that you stopped by hand runs again after that**.

`journalctl -u fleet-updater` has every update, also refused ones, and who signed each release that was accepted. `docker compose --project-directory /opt/fleet logs`
has the app's log.

### What can run at the same time

All commands take one lock, `/var/lib/fleet/updater/lock`, except `status`, `make-room` and `fleet restore` with a backup of Pulse, which has the lock of Pulse (below). So does the update button. A second one waits
without a message until the first has finished, then runs.

| While this runs | Fleet | Jobs and scheduled tasks | Back up now | `fleet backup`, `fleet restore`, `install.sh` |
|---|---|---|---|---|
| `fleet backup` | Runs | Go on | Works | Wait |
| A backup or restore of Pulse | Runs. Pulse is away | Go on. A reading of Pulse fails and is repeated | Works. The one of Pulse waits | `fleet backup` and the part of `install.sh` for Pulse wait |
| Update or Go back, during the download | Runs | None starts. A running task goes on. If a job was running before `install.sh` was started, the update is refused after the download | Works | Wait |
| Update, Go back or restore, after that | Stopped, then watched for 2 minutes | None starts. A task that was running is cut off | Only while Fleet runs. What it saves is lost if the change is undone, but the file stays | Wait |

- **Back up now** and the nightly backup are made by the app and do not take the lock.
- The backups of Pulse have a lock of their own, `/run/fleet-pulse.lock`. An update of Fleet does not wait for them, and does not touch Pulse.
- `fleet restore` is refused while a job runs, and so is an update. A scheduled task does not stop them.
- If the button is pressed while the lock is held for over a minute, the page says that the updater did not react, and
  nothing is installed. Press it again later.

## Updating

Fleet looks for a new release once a day. **Settings > Updates** shows what changed. **Update Fleet** then:

1. stops new jobs and scheduled tasks. The button is off while a job is running.
2. downloads the release and checks its signatures. Until here Fleet keeps running, and a refusal changes nothing.
3. stops Fleet, makes a backup, starts the new version and watches it for 2 minutes.
4. puts back the old version **and the backup** when that fails, and says why on the page.

Fleet is away for less than a minute. The page connects again by itself.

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

Wait 3 minutes, then load the page again, and change nothing before that. The page of 0.1.4 can look finished after about 10 seconds,
while the updater still watches for 2 minutes and undoes the change when 0.1.4 fails.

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

**Never do this from 0.2.0 or newer to 0.1.4 or older.** The older Fleet refuses the newer database, so the newer one is put back, and nothing is
gained. The older setup has also written `/opt/fleet/settings.env` without `FLEET_SECRET_KEY`, so Fleet cannot log in to machines or open its saved
keys. `install.sh` from the newer clone repairs that: it takes the key from `/etc/fleet/private/secret-key.env`. To get the older version, use only the
`fleet install` command below, which leaves the settings alone.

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
```

```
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
`dbip-city-lite.mmdb`, or `geolite2-city.mmdb` and `geolite2-asn.mmdb` when GeoLite2 is chosen. These are not in the backups. The worker downloads them again when they are missing or damaged: DB-IP within an hour, GeoLite2 at its start or the next day.

| File name starts with | Made |
|---|---|
| `scheduled` | Every night at 02:30, in winter, in the timezone that Fleet was installed with, or when Settings > Schedules says. In summer it is 03:30 |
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
  the timezone of Fleet.
- **They are on the same disk as Fleet.** They help after a mistake or a bad update, not after a lost disk. Point restic
  at `/var/lib/fleet/app/data/backups`.
- A backup that was missed while the machine was off is made when Fleet starts.
- Switched off in Settings > Schedules, no backup is made and no old one removed. The dashboard says so as long as it is off. The same goes for those of Pulse.

### Backups of Pulse

On a machine with Pulse, each backup of Fleet on schedule, **Back up now** and `sudo fleet backup` also make one of Pulse. It has the whole
folder of Pulse, with its history, settings and the key of its secrets, and the password and tokens that Fleet has for it.

- They are in `/var/lib/fleet/pulse-backups`, which only root can open, as `pulse-<reason>-<time>.tar.gz`. The reasons are `scheduled`, `manual` and `before-restore`.
- **Pulse is stopped for each one,** because its makers say that its data can only be copied while it is stopped. It was away for 1 second with new data and for 2 to 6 seconds with 1.2 GB. Measurements of that time are missing. On a slow disk it can answer late for some more seconds, while the copy is packed.
- **Kept like those of Fleet:** those older than 14 days are removed after one on schedule has worked.
- **No backup is made, with a warning,** when Pulse is stopped or does not work, when its data has more than 2 GB or 100,000 files, or when less than 3 GB would stay free. Needed are twice the size of the data. Pulse is not stopped then. `fleet backup` still ends with 0.
- The warning, or the reason of a failure, is in Settings > Backups and in `sudo fleet status` until the next one works. `fleet status` also says when the last one is more than 8 days old. `journalctl -u fleet-pulse-backup` has all that the app asked for.
- **After a power failure** Pulse is started again at the next start of the machine, and half a backup is removed. The same happens when the command was killed. By hand: `sudo systemctl restart fleet-pulse-backup`. When the container of Pulse is gone or cannot start, run `install.sh` with `--pulse`.
- The app gets at most one in 10 minutes, and 6 by hand and 2 on schedule in 24 hours. Those that failed count too. `sudo fleet backup` has no such limit.
- **When space is short, none is made and so no old one is removed either.** Delete old ones yourself.
- **More than 2 GB:** in Pulse, shorten how long it keeps its history. Until then copy the data by hand: stop Pulse with `sudo docker stop fleet-pulse`, copy `/var/lib/docker/volumes/fleet-pulse-data/_data`, and start it with `sudo docker start fleet-pulse`.
- After **Go back** to a Fleet from before these backups, only `sudo fleet backup` makes one.
- Point restic at this folder too. **Whoever has one of these files has the secrets of Pulse:** see "The backups of Pulse" in `docs/security.md`.

### Restoring

```
sudo ls /var/lib/fleet/app/data/backups
```

```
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

**A setup that ran while the backup was made** shows "Setup failed" after the restore, because no worker works on it any more. The
machine itself is as it was before the restore. `guides/updating-fleet.md` says what to do.

**Pulse** is restored alone, and only when you name its file:

```
sudo ls /var/lib/fleet/pulse-backups
sudo fleet restore pulse-scheduled-2026-12-31T08-30-00.000Z.tar.gz
```

Every file in the backup is first compared with the list in it, and a damaged one is refused before Pulse is stopped. Then Pulse
stops, its present data is saved as `before-restore`, and the backup takes its place. Pulse must answer and take Fleet's token within 3 minutes. Otherwise,
and also after a power failure in the middle, the data from before is put back.

- What was measured or changed in Pulse after the backup is gone. **An agent that was installed after the backup has a token that Pulse does not know any more.** Install the agent again on the tab Usage of that machine.
- On another Fleet host, install Pulse there first with `--pulse`, then give the path of the copy. The agents of other machines go on reporting to the old address, unless they use the Service of Pulse. The old Fleet host stays in Pulse until you remove it there.
- A backup from a newer version of Pulse is refused.
- When the present data is too large to be packed, or cannot be read, it is kept as a folder `_fleet-kept-<time>` in `/var/lib/docker/volumes/fleet-pulse-data`, and the message names it. Delete it when you do not need it.
- After an undone restore, a folder `_fleet-restored-<time>` can be left there when it could not be deleted. The message names it. Nothing needs it, so delete it: it holds the secrets of Pulse.

**On a new machine:** install Fleet there first, then do the same. A backup of Fleet is only its database, so these have to come from elsewhere:

- **Your copy of `data/keys/` and of the secret.** Without them Fleet cannot log in to the machines: see `guides/without-fleet.md`.
- **Everything in `data/integrations/`, which is entered again:** the client of Tailscale, the keys of Porkbun, the addresses for notifications (until then Fleet sends nothing, also not about a critical finding), an access to Pulse
  that was entered by hand, the keys of iplocate.io and MaxMind, and the keys of TrueNAS systems. The token of a Proxmox node is made by its setup: run that again. Without it only the step that adds the node to Pulse fails.
- **Certificates of sites** (`data/certificates/`) are not in a backup. Fleet makes none yet.
- **Logins that waited for a job** (`data/queued-logins/`) are gone on purpose. Start such a setup again.

The spec's
`install.sh --restore` does not exist yet.

## Schedules and notifications

- **The timezone** of all times in Fleet is at the top of **Settings > General**. Until one is saved there, it is `fleet_timezone` of `/etc/fleet/bootstrap.yml`. It only changes how times are shown and entered. Schedules are kept in UTC, so summer time moves their shown time by an hour.
- **After the update to this version,** a machine that installs its updates at a set time does so at the old time until you press **Apply to the machine** on its Updates tab.
  The machine that Fleet runs on is never changed by Fleet: for its own automatic updates, change `fleet_timezone` in that file and run `install.sh` again.
- **Settings > Schedules** has every task with its last run, its next three and **Run now**. A change works within a second. While a job works on a machine, its tasks wait. The reason of a failed run is only in the log: `sudo docker compose -p fleet logs worker`.
- **Restart window** is off. Turn it on there for all machines, or on the tab Schedules of one. A machine then restarts in that time when an update needs it. When it does not, the reason is with the last run on the tab Schedules, or in the job of the restart on the tab Jobs. When a machine is not back after 15 minutes, a critical message says so, and no other machine with the same main role restarts by itself until a full check has seen it, or for a day.
- **Benchmark** runs on the 1st of each month between 02:00 and 05:00, one machine after the other. It loads the CPU and the disk for about 4 minutes, and the network test uses at most 10 GB for each machine (**Settings > Benchmarks**). A machine that is busy, or whose turn did not come, is skipped, with the reason on its tab Benchmarks. When its turn did not come, Fleet tries again the next night.
- **Settings > Notifications** takes one address each for a webhook, ntfy and Discord. Saving sends nothing, so press **Send a test message** afterwards. Until then the card says "Not tested". A new critical finding goes there at once, and the rest once a day at 08:00.
- **The bell in the title bar** has the same messages, also without any address, and what this page has said since it was loaded. An entry with a finding that is open cannot be dismissed: fix it, or press **This is expected** on the page of the machine.
- **Uptime** has the monitors. One message says that something is down and one that it works again. With only the Fleet host as a place, a fault of its own connection looks like an outage of every target: add a second place.
- **Errors in logs** are counted every 5 minutes, once there are log servers. The dashboard has them for the last 24 hours, and the tab **Errors** of a machine shows the latest when you press the button. "Unknown" means that nobody could count, and "(old)" that the last rounds failed or that no new lines arrive: the tab says why.
- **"There is a problem with the logs"** names the log server that gets nothing, or what is wrong with the one on the machine. Look at `systemctl status vlagent systemd-journal-upload` on the machine. When the log server itself does not answer, comes and goes for an hour, or stores no lines, the finding is on the machine that it runs on.
- **The heartbeat** in Settings > Integrations is the only thing that tells you when Fleet itself is down. It stops when the machine, the worker or the web app is down, and when the disk is full. Its grace time at the external service must be longer than an update of Fleet takes, so 5 minutes: no signal is sent from the start of the download until the 2 minutes of watching are over. With a slow connection, or when the update is undone, that can take longer, and the alarm comes although nothing is wrong. It ends with the next signal.
- **"May not have arrived"** beside a message: the receiver took the connection and gave no answer, or Fleet was killed meanwhile. Fleet does not send it again, because it could arrive twice. A critical one is named in the next daily summary.
- **"Gave up"**: Fleet tried for 24 hours at an address that did not take the message. The text below names it, and another address can have the message. What is still wrong is in the next daily summary.
- Without `FLEET_SECRET_KEY`, or with another one, the addresses cannot be decrypted. Enter them again.

## Setting up other machines

Give a machine an address, open its page and press **Set up**.

**For joining the tailnet, enter an OAuth client in Settings > Integrations.** Create it in the Tailscale admin console with the
scope "Auth Keys: Write" and the tag `tag:server`. "Devices, Core: Read" is optional: with it Fleet sees which machines are online and when a key expires. **Test**
says what is missing. Without a client the step is skipped, and **Run again** joins the machine later.

Fleet also needs these settings on the Fleet host:

| Setting in `/etc/fleet/bootstrap.yml` | For |
|---|---|
| `fleet_admin_user`, `fleet_admin_ssh_keys` | Your user on every machine. The installer has asked for them |
| `fleet_tailscale_client_id`, `fleet_tailscale_client_secret` | Optional. The same client, for who prefers a file. One that was entered in Fleet is used instead |

Run `install.sh` again after a change. **A Fleet from before this feature also needs that once,** because the button does not
write new settings.

- **A machine without working SSH** joins with one command from its console. For that, your Tailscale policy needs an SSH rule
  once: Settings > Integrations shows it, and "The rule for Tailscale SSH" in `docs/integrations.md` explains it.
- **Two ports must be reachable** from the Fleet host until the machine is on the tailnet: the one of the first login, and
  5822, where SSH listens after the step "Create your user". Open both in a firewall of the provider. If that step
  fails because of it, open 5822 and use **Run again**.
- **A machine that asks for a new password at the first login** cannot be set up with that password. Log in once yourself,
  choose another, and enter that one.
- **The console password** of your user is on the new machine until its next restart: `sudo cat /run/fleet/console-password`.
- **When Fleet's logins are all refused,** press **Set up** on its page and start from the beginning. An active machine that was
  installed again gets that button when its last setup has failed because a login did not answer or the fingerprint changed: use
  **Run again** first, and wait until it gives up, which takes up to 10 minutes. In the first screen, choose the address from the
  provider, not the old one of Tailscale. After a setup that got past "Create your user", log in as your admin user on port 5822 with Fleet's key.
- **Machines at home:** the first one joins the tailnet with a command. Turn on **Home gateway** on its page after its setup, and Fleet reaches the others at the same location through it. The guide is
  `guides/machines-at-home.md`. Turn off the expiry of the gateway's key in Tailscale: without the gateway, Fleet reaches nothing behind it.
- **A Proxmox node** has its own steps, and the guide `guides/adding-a-proxmox-node.md`. From then on its panel answers only on the tailnet.
- **DNS names** need the keys of Porkbun in **Settings > Integrations**. Without them that step is skipped, and **Run again**
  creates the names later.
- **After a failure** use **Run again** on the page of the job. It goes on where it stopped.
- **Pulse never stops a setup.** When the machine cannot be connected to it, public SSH is closed all the same, the setup ends as done, and the page of the machine warns until it is connected. Repair what the warning says, then press **Install the Pulse agent again** there, or **Add to Pulse again** for a Proxmox node.

**If `FLEET_SECRET_KEY` is lost,** such as after moving only `/var/lib/fleet/app/data` to a new machine, Fleet cannot open its
SSH keys, and the first step fails with "Fleet's own SSH key cannot be decrypted". Put the old line back into
`/opt/fleet/settings.env` in place of the one there, with nothing before it, delete `/etc/fleet/private/secret-key.env`, which has the new one, and run `install.sh` again. The role
keeps the key in both files and stops when they differ. Keep a copy of that line and of
`/var/lib/fleet/app/data/keys/` outside the machine: without them a new installation makes new keys, and the machines set up
before know only the old one. The nightly
backups have neither the keys nor this line.

## A full disk

Fleet can be read with no byte free, also after a restart of the machine, or when Fleet was stopped and is started again. Nothing can be saved until there is space.

| | While the disk is full |
|---|---|
| Pages | Work, with a notice at the top. The notice first appears below 3 GB of free space |
| Saving, Back up now | "The disk of the Fleet host is full, so nothing was saved" |
| Jobs and scheduled tasks | None starts while a backup would not fit. The worker continues by itself when there is space |
| A job that runs | Goes on. A step that must save something fails with "The disk of the Fleet host is full", and **Run again** continues there. A step that only has its end or a login left to save waits for space. The page shows either only when there is space |
| Update, Go back, `fleet restore`, `fleet backup` | Refused before Fleet is stopped, with the space that they need |
| A backup of Pulse | Left out below 3 GB of free space. When the disk becomes full in the middle, Pulse is started again and what was copied is removed |
| A change during which the disk becomes full | Undone. The page may get the result only when there is space |

**Free some space, and everything goes on by itself,** within a minute or two. `sudo fleet status` shows the free space. To
find what is large: `sudo du -xh --max-depth=2 / | sort -h | tail`. Often it is Docker: `sudo docker system df`.

**Fleet never deletes a backup to make space.** They are in `/var/lib/fleet/app/data/backups` and `/var/lib/fleet/pulse-backups`, and you can delete old ones.

What does not work:

- **Dokploy after a restart of the machine on a full disk.** It stays stopped when there is space again, until
  `sudo systemctl restart docker`: see "Dokploy lost its Swarm". Fleet itself comes back.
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
| "The updater on the Fleet host did not react" | `systemctl status fleet-updater.path`. Run `install.sh` again to repair it |
| "Fleet sends signals even if the web app is down" in Settings > Integrations | `/opt/fleet/compose.yaml` is older than the images, and the two containers share no `/socket`. Run `install.sh` again |
| "The web app did not respond, so no heartbeat was sent" or "The web app is not working ..." at the task Heartbeat | The container `web` is stopped, hangs or cannot read the database. If Fleet opens and the text stays for more than 2 minutes, look for "The worker cannot ask" in `sudo docker compose -p fleet logs web`, which has the reason |
| "The signature ... was not accepted" | The release was not made by the repository's release workflow, or was changed. **Do not work around it** |
| "Release ... has no signature" | The release has no file with its signature: its workflow did not finish, or someone made the release by hand. Nothing was installed. Look at the run of the release workflow |
| "This release needs changes to the machine's setup first" | It has a setting this machine does not know. Run `install.sh` from a new clone |
| "is for another version, repository or version of the updater" | The updater is too old for it, or the wrong repository. The same |
| "does not keep running", "was not healthy" | The new version fails. The page has the last error from its log. Fleet runs the old version |
| "Putting back ... failed too" | Fleet was not healthy in time with the old version either. `sudo fleet status`, then the log of `web`. The old version and its data are back, so restore another backup or install a release with the fix. If putting them back was itself what failed, the message ends with "The updater tries again by itself": it does so twice, 30 seconds apart. After that, repair what the message names and run `sudo systemctl restart fleet-updater`. After a full disk the updater goes on until it works |
| "Fleet is not started completely", "Docker did not start ..." | A container of Fleet is stopped, damaged or left over from a change that was cut off. `sudo systemctl restart fleet-updater` makes it again. The data is not in the containers |
| "Docker cannot remove ..." | Docker holds on to a damaged container. Restart the machine. The updater then goes on by itself |
| "Putting back ... failed too: Fleet was not healthy after 120 seconds. its log has no reason", "container is marked for removal and cannot be started", or "RWLayer of container ... is unexpectedly nil", on a machine that was last set up with 0.1.2 or older | A fault of the older updater, when it was killed or the power failed in the second in which the containers were replaced. Restarting its service does not help. See "Repairing Fleet with an older updater" |
| "The disk of this machine is too full", "The disk of the Fleet host is full" | Free some space: see "A full disk" |
| "Removing the container ... It is made again" in the log | Nothing to do. This is part of every change. It also repairs a container that Docker lost track of on a full disk |
| The machine lost power during an update | Nothing to do, with an updater of 0.1.3 or newer. It undoes the change at the next start, in whatever state the containers are. With an older one, look at `sudo fleet status` and see "Repairing Fleet with an older updater". During the download nothing had changed yet, so the page only says that it was cut off, and you can try again. If that fails too, see the next row |
| After a power failure during the download, the same update fails with "docker pull failed: failed to prepare extraction snapshot", or is undone with "its log has no reason" | Docker kept half of the image and does not download it again. `sudo docker image prune --all --force`, then press the button again. It removes every image that no container uses, on the whole machine. Go back then downloads its images again, while Fleet is stopped. **Go back to a version made with `--build` no longer works after it**, because no registry has those images |
| "its backup ... is gone", or "Putting back ... failed too: ... The backup ... is damaged" | The change that was cut off cannot be undone with its own backup, and every other command stops there. Choose another: `sudo fleet restore <file>`. It puts back the old version with that one. Until a backup works, Fleet can stay stopped, so choose again if that one is damaged too. What was in Fleet is saved first as `before-undo` |
| The updater was killed during an update, such as when memory ran out | Nothing to do, with an updater of 0.1.3 or newer. It starts again after 30 seconds and undoes the update. With an older one, look at `sudo fleet status` and see "Repairing Fleet with an older updater". If it was still downloading, nothing had changed: press the button again. When `install.sh` or `fleet restore` was killed instead, nothing starts by itself: `sudo systemctl restart fleet-updater` undoes what they began |
| "this clone has Fleet ..., which is older than" | `git pull` in the clone. To install the older version on purpose: "Downgrading" |
| "cannot tell which version of Fleet is on the machine", "its version is not known", or a `from_json` error of the role | `/etc/fleet/updater.json` or `/var/lib/fleet/updater/state.json` is missing or damaged, so an old clone cannot be told from a new one. See "The updater's files are damaged" |
| "A job is running" from `install.sh` or `fleet restore` | Wait for the job. Stopping Fleet would cut it off. If the job hangs: `docker compose --project-directory /opt/fleet stop worker`, then try again |
| "FLEET_SECRET_KEY is not the same in", or "is damaged", from `install.sh` | Fleet's settings were not changed. Put the right line, from your own copy, in `/opt/fleet/settings.env`. Only then delete `/etc/fleet/private/secret-key.env`, and run `install.sh` again. Without a copy of your own, first copy both files somewhere safe, and look for the line in `/opt/fleet/.env`, which is what Fleet runs with. Delete no file that may have the last key |
| `Settings are missing or wrong` in the log | Names the setting, never its value. See `.env.example` |
| `migrations were skipped` | The new version has a migration dated before one that is applied. A mistake in the release |
| `rows that refer to missing rows` | The database is damaged. Restore a backup |
| `A server function failed` | Has the reason that the browser does not show |
| "The home gateway ... does not respond over Tailscale" | It is off, or its key in Tailscale has expired. The machine behind it can be fine, and what Fleet knows about its login stays. After that, use **Run again** |
| "The home gateway ... shows a different fingerprint" | It was installed again, or something else has its address. Fleet connects to nothing behind it until its own login works: test it on the page of the gateway |
| "does not forward connections" | The SSH server of the gateway has `AllowTcpForwarding no`. Fleet needs `yes`, which is the default |
| The keys of Porkbun or the client of Tailscale "cannot be decrypted" | `FLEET_SECRET_KEY` is missing or has changed, or the file was damaged. Enter them again in **Settings > Integrations** |
| "was changed outside Fleet" | Somebody changed a record of Fleet at Porkbun. Change it back or delete it there, then try again. Fleet creates a deleted one again |
| "already exists with the value ..., and Fleet does not manage it for this machine" | Another record has the machine's name. Delete it, on the page Domains or at Porkbun, or give the machine another name |
| "has no HTTPS certificate" from `install.sh` | Let's Encrypt refused a new certificate. Fleet runs, and only its address, and those of the Dokploy panel and Pulse, do not open. The message says until when. Let's Encrypt gives that time, and it can move if more certificates are requested. Nothing has to be run again: Tailscale tries again every hour and at each visit. To see what it says: `sudo journalctl -u tailscaled --since '-1 hour' \| grep -i cert` |
| "at most 5 certificates in 7 days for the same name" | The limit for the name. A machine needs a new certificate each time it is set up from nothing, such as after you install the server again. Another name in the Tailscale admin console avoids the wait: run `install.sh` again afterwards. To install a server again without using one up, keep `/var/lib/tailscale` |
| "at most 50 certificates in 7 days for all new names in a tailnet" | The limit for the whole tailnet. Another name does not help, because it counts too. Names that already had a certificate do not count when theirs is renewed |
| "Fleet does not know it. If it is yours and right, run this once: sudo fleet-rollback load" | `/etc/ufw/before.init` or `after.init` has a script that is not from Fleet. Read it. The command loads the firewall again and says whether SSH is closed afterwards, and who else is let in. Run it again after each change of the script |
| "The chain fleet-load in memory keeps SSH closed, except over the tailnet, and stays" | A script of UFW has let SSH in, or something else does, and only this chain keeps it closed. Repair the script, then run the commands that the message names. `sudo fleet-restore-ssh` opens SSH to everybody and takes the chain away |
| "An installation of packages was cut off" | In the checks. Press **Install all updates**. On the machine, `sudo apt-get check` shows it. apt says to run `dpkg --configure -a`, but the package guard does not work there: first ask `sudo fleet-audit --ssh-after-load` |
| "Fleet has left out "ufw app update all" while packages are installed" | In the output of an update or in `journalctl -t fleet`. A line in a file of UFW would open SSH with the next load. The packages are installed. Take the line that it names out of its file |
| "Fleet did not restart the machine. UFW loads its files when the machine starts" | The same line. Take it out, then restart again |
| "is not a plain setting of UFW" | The line is in `/etc/default/ufw` or `/etc/ufw/ufw.conf`, which a shell reads. Write it as `NAME=value` or `NAME="value"`, or take it out |
| "The undo ran, and SSH is open to the internet" | A file of UFW had a line that lets SSH in, already before the change. `sudo fleet-audit --ssh-now` names it. Take it out of its file, run `sudo ufw reload`, then close public SSH again |
| `Refused a request`, `untrusted_proxy` | The request did not come through Tailscale Serve, or `FLEET_TRUSTED_PROXIES` is wrong |
| `The location database cannot be used` | "Detected from IP" does not work, and locations are chosen by hand. Look for `could not be downloaded` in the log of `worker` |
| `GeoLite2 cannot be used, so DB-IP is used` | The files are missing, damaged or older than their license allows. Settings > Integrations has the reason under **Fallback database**. **Test the saved key** there also starts a new download |
| `iplocate.io could not be contacted` | The fallback database answers in its place. Settings > Integrations has the reason. Fleet asks again after 10 minutes |
| `Fleet's SSH keys could not be made` | Has the reason. Without `FLEET_SECRET_KEY` run `install.sh` again |
| Nothing after the start of `worker` | It waits for `web` to create or migrate the database |

### Repairing Fleet with an older updater

For a machine that was last set up with 0.1.2 or older (`setupVersion` in `/etc/fleet/updater.json`). The button does not replace the
updater, only `install.sh` does. After a kill or a power failure in the second in which the containers were replaced, one of them can stay
stopped, and the page then says "... is being put back" for ever or does not answer. `sudo fleet status` names the version. The data is
back already or will be put back.

**Run the setup again from a newer clone.** That replaces the updater and repairs Fleet. The command is under "Updating".

Or on the machine, with the version that `sudo fleet status` shows, and not while it says that a change is running:

```
sudo sh -c '
  docker ps --all --quiet --filter label=com.docker.compose.project=fleet | xargs --no-run-if-empty docker rm --force
  systemctl restart fleet-updater &&
  fleet install <version>'
```

- `docker rm` removes every container of Fleet. They hold no data. The other two undo what is still open and make them again.
- The last line alone can fail with "container is marked for removal and cannot be started" or "RWLayer of
  container ... is unexpectedly nil": Docker kept a container that nothing can start. With the older updater, a
  restart of the machine does not repair it.
- Do not look for that container by its state. It can be `dead`, but also `exited` or `created`, and its name can begin with letters
  and digits, as in `<hex>_fleet-worker-1`.

### The updater's files are damaged

Without `state.json` the updater takes the machine for one without Fleet: it installs without a backup and cannot undo that.
So first find out which version ran, and make the backup by hand:

```
sudo cat /var/lib/fleet/app/status/installed.json /etc/fleet/updater.json; sudo fleet backup
```

`version` in the first file is what ran. `setupVersion` in the second is the version of the last setup. Take a clone with the
higher of the two, delete the damaged file, and run `./bootstrap/install.sh --allow-downgrade root@<ip>` from it. The option
is needed only because nothing can be compared. The run writes the missing file again. There is no Go back afterwards.

**Do not edit `/opt/fleet/compose.yaml` or `/opt/fleet/.env`.** Each update replaces both. Settings are in
`/etc/fleet/bootstrap.yml` and take effect with the next run of `install.sh`.

## Making a release

Notes for a release that has no number yet are collected in `releases/NEXT.md`.

1. Rename `releases/NEXT.md` to `releases/X.Y.Z.md` and complete it, and make a new `releases/NEXT.md` with the two headings below and nothing under them. The notes need the headings `## What changed` and `## To do by hand`, and one line
   `Machine setup: changed` or `Machine setup: unchanged`. It is `changed` when anything in `bootstrap/` must run again on
   existing machines. The owner reads this text in Fleet, so write it in plain language. Fleet leaves that one line out, and for `changed` shows a tag and the command for `install.sh` instead.
   Lines can be wrapped as everywhere: the workflow makes one line of each paragraph, because GitHub shows every line break
   in the notes of a release. `node scripts/release.mjs notes X.Y.Z <file>` writes the same text.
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

## Opening Fleet, the Dokploy panel and Pulse

From a device on the tailnet, with the Fleet host's own name:

| What | Address |
|---|---|
| Fleet | `https://atlas.<tailnet>.ts.net:8443` |
| Dokploy panel | `https://atlas.<tailnet>.ts.net:8444` |
| Pulse | `https://atlas.<tailnet>.ts.net:8445`, and `https://pulse.<tailnet>.ts.net` once its Service works |

With HTTPS off for the tailnet, all are `http://` on the same ports. Turn it on at
`https://login.tailscale.com/admin/dns`, then run `install.sh` again.

**Create the Dokploy admin account right after the installation.** Until then, any device that the Tailscale policy
lets through to the machine can do it. The panel also answers on port 3000 over the tailnet.

`tailscale serve status` on the machine shows what is published.

## Pulse

**Install:** create the admin of the Dokploy panel and an API key there, under Settings > Profile. Then, on the workstation:

```
./bootstrap/install.sh --pulse root@<address of the Fleet host>
```

It asks for the key, and removes it from the machine when the setup has succeeded. Delete the key in Dokploy afterwards. After that Fleet reads Pulse by itself. Other machines get the agent in their setup, or with **Install the Pulse agent** on their tab Usage.

**Sign in to Pulse** as `admin`. The password: `sudo jq -r .admin_password /etc/fleet/private/pulse.json`. When you change it in Pulse, change it in that file too, or the next run of `install.sh` stops and says so.

**Its data** is in the Docker volume `fleet-pulse-data`. It is in backups of its own: "Backups of Pulse" above.

| Seen | What to do |
|---|---|
| "Pulse cannot be reached" in Fleet | `sudo docker ps --filter name=fleet-pulse`, and `systemctl status fleet-pulse-worker.socket`. Fleet shows the last data until then |
| "Pulse does not accept ..." in Fleet | A token was deleted in Pulse. Run `install.sh` again, which makes it again |
| "Pulse is stopped" in the output of `install.sh`. The rest of the setup went on | Start it in the panel of Dokploy, or run `install.sh` with `--pulse` |
| "Pulse has an admin already" | `/etc/fleet/private/pulse.json` is lost or has no password. Each backup of Pulse has it, in `access` of its `manifest.json`: put `admin_password` and `tokens` from there into the file, and run `--pulse` again. Without a backup the way out is to delete the service in Dokploy and the volume `fleet-pulse-data`, which deletes the history, and to run `--pulse` again. Then install the agents again |
| "This machine cannot reach Pulse" in a job or on the page of a machine | The Tailscale policy: "What the Tailscale policy needs" in `docs/security.md` |

## Log servers

Two machines with the role Logging keep the logs of all machines, each a full copy, for 30 days or until they use 70% of the disk. The guide "Log servers" has the steps to set them up. Each is three services of systemd, see "Role: log_server" in `docs/bootstrap.md`.

| Seen | What to do |
|---|---|
| A log server is away | On it: `systemctl status 'fleet-log-*'`, then `journalctl -u fleet-log-store -u fleet-log-gateway -n 50`. "Tailscale does not have the address" means what it says, and only the reader of syslog says it. What waits arrives afterwards by itself |
| A log server takes no more logs | Less than 5% of its disk is free. Free some space: when the two newest days fill the disk, the store deletes nothing by itself, and no new day can begin. The machines keep the lines until then |
| "The log server on this machine discards new lines" | `journalctl -u fleet-log-store \| grep inactive` shows it. `sudo systemctl restart fleet-log-store`, and if the store was set up before this finding existed, **Install again** in **Settings > Integrations**. Lines that were discarded meanwhile are only on the other log server |
| "... of logs never got to ..." or "... refused logs for good" in **Checks** | The buffer was full, or something else than the log server answered. The other log server may have the lines. The finding goes after 7 days |
| A machine sends nothing | On it: `journalctl -u vlagent -u systemd-journal-upload -n 50`, and `sudo curl -s --unix-socket /run/vlagent/http.sock http://vlagent/metrics | grep pending_data` shows what waits |

**To read logs without Fleet,** on a log machine:

```
sudo sh -c 'printf "user = fleet:%s" "$(cat /etc/fleet/log-server/store-password)" | curl -sK - http://127.0.0.1:9428/select/logsql/query -d "query=_time:1h _HOSTNAME:=atlas" -d limit=100'
```

### Rebuilding a log server

A new log server gets new lines only. The older days come from the other one, as snapshots of its partitions, one for each day in UTC. **Wait until the day after** the new server began: the other one then has all of that day, and the new one only a part.

1. Set the machine up with the role Logging, and choose **Install the log server** and **Send from all machines** in **Settings > Integrations**.
2. The next day, as root on the **good** log machine (`sudo -i`):

   ```
   ask() { printf 'user = fleet:%s' "$(cat /etc/fleet/log-server/store-password)" | curl -fsSK - -X POST "http://127.0.0.1:9428/internal/partition/$1"; }
   ask snapshot/list | jq -r '.[]' | while read -r path; do ask "snapshot/delete?path=$path"; done
   ask list | jq -r '.[]' | grep -v "$(date -u +%Y%m%d)" | while read -r day; do ask "snapshot/create?partition_prefix=$day"; done
   ```

   A snapshot uses almost no space at first, and VictoriaLogs deletes it after 3 days. It answers only inside the machine, and to `POST` only.
3. On your workstation. Put in both names and your user:

   ```
   ssh -p 5822 <user>@<good> "sudo sh -c 'cd /var/lib/fleet-log-store/partitions && tar -c --transform=s,/snapshots/[^/]*,, */snapshots/*'" \
     | ssh -p 5822 <user>@<new> "sudo sh -c 'mkdir -p /var/lib/fleet-log-store/copied && tar -x -C /var/lib/fleet-log-store/copied'"
   ```

4. As root on the **new** log machine:

   ```
   ask() { printf 'user = fleet:%s' "$(cat /etc/fleet/log-server/store-password)" | curl -fsSK - -X POST "http://127.0.0.1:9428/internal/partition/$1"; }
   cd /var/lib/fleet-log-store
   chown -R fleet-log-store: copied
   for day in $(ls copied); do
     if [ -e "partitions/$day" ]; then
       ask "detach?name=$day" || { echo "Stopped at $day"; break; }
       rm -r "partitions/$day"
     fi
     mv "copied/$day" "partitions/$day" && ask "attach?name=$day" || { echo "Stopped at $day"; break; }
   done
   rmdir copied; ask list
   ```

   The last line must name every day. Logs go on arriving meanwhile.
5. Delete the snapshots on the good machine with the third line of step 2.

Carried out as written on 2027-01-01 between two test machines, and again after the log servers became services, with three days of 2,000 lines, of which the new server had 300 of one day: it then had all 6,000, each once. Large amounts were not tried.

### New tokens for the log servers

When a machine was taken over, or when Fleet cannot open the tokens any more because its secret key is another one:

1. On the Fleet host: `sudo rm /var/lib/fleet/app/data/integrations/log-servers`
2. In **Settings > Integrations**, choose **Install again** for the first log server, wait until the job has ended, and do the same for the second. From now on machines with the old token are refused. They keep their lines and lose none.
3. Choose **Send from all machines**, and run `install.sh --logs` for the Fleet host.

## Closing public SSH

**A machine that Fleet set up** is closed at the end of its setup, except at home and without Tailscale. For one that is still
open, press **Close public SSH** on its page. The screen before it says what is closed and how you get back in. Tick
**Restart the machine once** if nothing important runs there: only that shows that Tailscale comes back by itself.

**The Fleet host,** and one that was set up without Fleet, is closed from the workstation that set it up, on the tailnet.
Close another machine from Fleet first, to see that it works with your Tailscale policy. Then wait until no job runs, because
the restart would cut it off, and run the command that the page of the Fleet host shows:

```
./bootstrap/install.sh --lockdown atlas
```

If the Fleet host is at home, first set `fleet_hosting: home` and `fleet_home_network`, such as `192.0.2.0/24`, in
`/etc/fleet/bootstrap.yml` on it. Fleet does not fill them in there, and without them SSH from your home network is closed too.

The command asks nothing, takes a few minutes and restarts the machine once. For a machine in use, set
`fleet_lockdown_reboot: false` in `/etc/fleet/bootstrap.yml` on it first. The page shows the result a few minutes
after the restart, when `fleet-audit` has run again. Without a restart that can take an hour.

Afterwards:

| Way in | Command |
|---|---|
| Tailscale SSH | `ssh alex@atlas` |
| Normal SSH server, with your key | `ssh -p 5822 alex@atlas` |
| At home, from the home network, with your key | `ssh -p 5822 alex@192.0.2.10`, with the address of the machine there |

A machine at home that was closed by an older version of Fleet can lack the rule for the home network. Press **Check it now**
on its page once: Fleet shows the network and adds the rule. Do the same after the home network has changed.

5822 here and below is the default of `fleet_ssh_port`. The Serve ports above can be changed too: see "Another SSH port" and
"Publishing on the tailnet" in `docs/bootstrap.md`.

## Turning off the first login

If a setup started with a user such as `ubuntu`, that user can still log in. First log in as your own user once. Then press
**Turn off ubuntu** on the page of the machine, or run this on it:

```
sudo usermod --lock --expiredate 1 --shell /usr/sbin/nologin ubuntu
```

```
sudo loginctl disable-linger ubuntu; sudo loginctl terminate-user ubuntu
```

The second command ends its sessions and its own services, which otherwise go on. The button does more: it also ends what the user
left running outside of them, and its output names the services of the machine that have programs of this user and stay.

To turn it on again: `sudo usermod --unlock --expiredate '' --shell /bin/bash ubuntu`. If its own services ran without a login
before, then also `sudo loginctl enable-linger ubuntu`. The output of the job says so when that was the case. SFTP and port forwarding through
Tailscale SSH stay possible for people whom your Tailscale policy lets log in as that user. To end that, delete the user.

## Locked out

The owner's version is the guide `guides/locked-out.md`. Change both together.

**During a lockdown:** wait. The machine opens public SSH again by itself within 5 minutes after the change, or after its
restart. When it does not come back on the tailnet after the restart, or the job or the installer was cut off while it made the
change, it is at the latest 15 minutes after that. Then log in as before, with `ssh -p 5822 alex@<ip>`. This works with a full disk too, and a few seconds later when another program on the machine hangs. The job page says when the machine went back. **Run again** waits for that by itself.

**Later, when Tailscale does not work:** open the provider's console, log in as your user with the console password, and
run:

```
sudo fleet-restore-ssh
```

It needs no network and no free disk space. SSH answers on the public address again, on 22 and 5822, with your key. The firewall is as it was
before the first lockdown, so UFW rules added since then are gone. When it says that the saved settings are damaged, SSH is open and everything else is as it was. When it says "remove it" and shows a rule, SSH is open until the next restart only: remove that rule, and the machine finishes by itself. Repair Tailscale, run `install.sh` again for that machine, because newer rules of Fleet
are gone too, and then run `--lockdown` again.
Fleet tries SSH from outside every hour and then says that it is open, over IPv6 only through the machine chosen in **Settings > Checks**. The Fleet host is tried only through that one, over IPv4 too. **Close public SSH** on the page of the machine closes it again.

**A Proxmox node** has no `fleet-restore-ssh`. In the provider's console, log in as root with its password and run this. It opens the panel and SSH
to the internet again, and passwords over SSH:

```
pvesh set /cluster/firewall/options --enable 0
rm /etc/ssh/sshd_config.d/00-fleet.conf && systemctl reload ssh
```

Repair Tailscale, then press **Run again** on the job.

When the node has left your tailnet, such as after its key expired, **Run again** fails after 10 minutes, because Fleet still looks for it there. Then
press **Set up** on the page of the machine and log in on the public address. Fleet joins it again and closes everything again.

Without a console password, start the machine in the provider's rescue system and set one for your user. **Set it
before you need it:** `sudo passwd <user>`. The installer shows one only once.

## New connections fail after a firewall reload

If `ufw reload` was cut off, a guard keeps the machine closed: no new connections from the internet, except SSH before
lockdown. The tailnet still works. Log in over it and load the rules again:

```
sudo fleet-audit --ssh-after-load   # only go on when this says "closed"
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

**First look whether it is only stopped.** When the machine started with a full disk, Docker could not start the Swarm and does not
try again by itself. `sudo docker info` then shows `Swarm: error` with "no space left on device". Free some space and run
`sudo systemctl restart docker`. Dokploy comes back with its data, and nothing below is needed.

The role stops with this message when the volume `dokploy-postgres` exists but the Swarm secrets do not. The secrets
cannot be recovered from the machine: one is the database password, the other encrypts sign-in data.

- **The data does not matter:** remove the volume with `sudo docker volume rm dokploy-postgres` and run the role. This
  deletes every project, server and setting in Dokploy. Running apps on other machines keep running.
- **The data matters:** keep the volume and restore by hand. This has not been tested.
