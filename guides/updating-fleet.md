---
title: Updating Fleet and going back
version: 1.5.0
created: 2026-12-30 06:45 CST
modified: 2027-01-01 16:38 CST
tested: 2026-12-30
tested_versions: Ubuntu 24.04
tested_limits: IPv6 and a computer with macOS were not tested.
---

**Your part:** read what changed, and press one button. Fleet is unavailable for less than a minute. Your machines and apps are not affected.

## Updating

1. **Fleet:** checks for a new version once a day and shows it on the dashboard. To check now, press **Check now** in **Settings > Updates**.
2. **You:** read what changes. Look for the tag **Also changes this machine's setup**: see [below](#when-the-machines-setup-changes-too).
3. **You:** press **Update Fleet**. The button is disabled while a job is running.
4. **Fleet:** downloads the version and checks its signatures, stops, makes a backup, starts the new version and monitors it for 2 minutes. The page reconnects automatically.
5. **Fleet:** restores the old version and your data automatically if the new one does not work, and says why.

## When the machine's setup changes too

The button changes only Fleet, and not the Fleet host, the machine that Fleet runs on. A version with the tag **Also changes this machine's setup** needs one more command. If Fleet refuses the update and says that the setup must change first, run the command before the update. Otherwise, run it afterwards.

**You:** in the folder from which you installed Fleet, with the address of the Fleet host:

```sh On the computer that installed Fleet
git pull && ./bootstrap/install.sh root@<ip>
```

On another computer in your tailnet, in a clone of Fleet, with your user on the machine:

```sh On another computer
git pull && ./bootstrap/install.sh --admin-user <user> root@<Tailscale address>
```

- On the computer that installed Fleet, write `root` and the public address, as for the installation, even if both are closed. The installer remembers your user and the Tailscale address, but only on that computer.
- The other computer needs an SSH key that the machine accepts, and asks once whether you trust the machine.
- It takes 3 to 6 minutes on a machine that is up to date, and up to 20 with many pending updates. It changes only what differs, and also installs the newest version of Fleet.
- Do not run it while a job is running. If it would have to restart Fleet with a new version or changed settings, it stops at the end and says that a job is running. Wait for the job, and run it again. If nothing in Fleet changes, it does not check for jobs.

When you are done, the note about this command disappears from **Settings > Updates**.

## Going back

**You:** press the button that begins with **Go back to** in **Settings > Updates**, and confirm with **Go back**. It is available for 7 days after an update, and goes back only one version.

**You:** wait 3 minutes, then reload the page. Do not change anything in Fleet before that. The page of version 0.1.4 may look finished after a few seconds, but Fleet still monitors that version for 2 minutes. If it fails, Fleet restores the newer version and its data.

**Changes that you made in Fleet since the update are lost.** The database goes back too. A machine that was set up since then stays set up, but Fleet no longer knows about it.

## When the page does not work

**You:** log in to the Fleet host, and run:

```sh On the Fleet host
sudo fleet status
```

It shows the version, the last backup and what is wrong. If Fleet is stopped or was interrupted, this repairs it:

```sh On the Fleet host
sudo systemctl restart fleet-updater
```

To install an older version intentionally, check out that version in your clone and allow the downgrade. This keeps the database. **Do not do it with version 0.1.4 or older:** it cannot read the database, and Fleet then cannot log in to your machines until you have run the installer from the newer version again.

```sh On your computer
git checkout v<version>
./bootstrap/install.sh --allow-downgrade root@<ip>
```

On another computer, use `--admin-user` and the Tailscale address, as [above](#when-the-machines-setup-changes-too).

If the older version cannot read the database, the command ends with an error and the newer version of Fleet comes back. The machine's setup is then the older one. Fix that by running the installer again from the newer version. In both cases, `git switch master` brings your clone back, and updates work from there.

## Restoring a backup

Fleet makes a backup every night, and before every update. **Settings > Schedules** shows the time. The backups are in **Settings > Backups**, where **Back up now** makes one right away. They are on the same disk as Fleet, so keep a copy somewhere else too.

**Everything that was changed after the backup is lost.** Fleet saves the current database first, so you can go back to it in the same way.

**You:** choose a file from this list:

```sh On the Fleet host
sudo ls /var/lib/fleet/app/data/backups
```

Then enter its name:

```sh On the Fleet host
sudo fleet restore <file>
```

For a copy from elsewhere, copy it to the machine and enter its path. The file can have any name:

```sh On the Fleet host
sudo fleet restore ./my-copy.sqlite
```

To replace a broken machine with a new one, read [Rebuilding the Fleet host](without-fleet.md#rebuilding-the-fleet-host).

## Restoring Pulse

If Pulse is installed, it gets a backup of its own each time, with its history and settings. Pulse is unavailable for a few seconds while this runs. These backups are in **Settings > Backups** too. **Protect a copy of them like a password:** they contain the keys that you gave to Pulse.

**You:** choose a file:

```sh On the Fleet host
sudo ls /var/lib/fleet/pulse-backups
```

Enter its name. Only Pulse is restored, and Fleet stays as it is:

```sh On the Fleet host
sudo fleet restore <file>
```

An agent that you installed after that backup must be installed again: open the machine's **Usage** tab.

## After a restore

A machine whose setup was running when the backup was made now shows **Setup failed**. The restore changed nothing on the machine itself. **You:** open its last setup on its **Jobs** tab and press **Run again**. This repeats only what the backup does not record as done.

If that job fails with "Permission denied", the setup had got further than the backup shows, and `root` is turned off. **You:** press **Set up** on the machine's page. Choose **With Fleet's key**, enter your own user and the port 5822, and continue as in a first setup. If public SSH is closed too, press **Use a different address** first and enter the Tailscale address of the machine.
