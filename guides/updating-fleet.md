---
title: Updating Fleet and going back
version: 1.4.0
created: 2026-12-30 06:45 CST
modified: 2026-12-31 18:50 CST
tested: 2026-12-30
tested_versions: Ubuntu 24.04
tested_limits: IPv6 and a computer with macOS were not tested.
---

**Your part:** read what changed, and press one button. Fleet is away for less than a minute. Your machines and apps are not affected.

## Updating

1. **Fleet:** looks for a new version once a day and says so on the dashboard. To look at once, press **Check now** in **Settings > Updates**.
2. **You:** read what changes. Look for the tag **Also changes this machine's setup**: see [below](#when-the-machines-setup-changes-too).
3. **You:** press **Update Fleet**. The button is off while a job runs.
4. **Fleet:** downloads the version and checks its signatures, stops, makes a backup, starts the new version and watches it for 2 minutes. The page connects again by itself.
5. **Fleet:** puts back the old version and your data by itself when the new one does not work, and says why.

## When the machine's setup changes too

The button changes only Fleet, and not the machine it runs on. A version with the tag **Also changes this machine's setup** needs one more command. When Fleet refuses the button and says that the setup must change first, run the command before the update. Otherwise run it afterwards.

**You:** in the folder from which you installed Fleet, with the address of the central machine:

```sh On the computer that installed Fleet
git pull && ./bootstrap/install.sh root@<ip>
```

On another computer in your tailnet, in a clone of Fleet, with your user on the machine:

```sh On another computer
git pull && ./bootstrap/install.sh --admin-user <user> root@<Tailscale address>
```

- On the computer that installed Fleet, write `root` and the public address, as for the installation, also when both are closed. The installer remembers your user and the Tailscale address there, and only there.
- The other computer needs an SSH key that the machine accepts, and asks once whether you trust the machine.
- It takes 3 to 6 minutes on a machine that is up to date, and up to 20 with many waiting updates. It changes only what is different, and also installs the newest Fleet.
- Do not run it while a job runs. When it would start another Fleet, it stops at the end and says that a job is running. Wait for the job, and run it again. When nothing in Fleet changes, it does not look for jobs.

When you are done, the text about this command disappears from **Settings > Updates**.

## Going back

**You:** press the button that begins with **Go back to** in **Settings > Updates**, and confirm with **Go back**. It is there for 7 days after an update, and goes back one version only.

**You:** wait 3 minutes, then load the page again. Change nothing in Fleet before that. The page of version 0.1.4 can look finished after a few seconds, but Fleet still watches that version for 2 minutes. If it fails, Fleet puts back the newer version and its data.

**Changes that you made in Fleet since the update are lost.** The database goes back too. A machine that was set up since then stays set up, but Fleet does not know it any more.

## When the page does not work

**You:** log in to the central machine, and look:

```sh On the central machine
sudo fleet status
```

It shows the version, the last backup and what is wrong. This puts a Fleet in order that is stopped or was cut off:

```sh On the central machine
sudo systemctl restart fleet-updater
```

To install an older version on purpose, take that version in your clone and allow it. This keeps the database. **Do not do it with version 0.1.4 or older:** it cannot read the database, and Fleet then cannot log in to your machines until you have run the installer from the newer version again.

```sh On your computer
git checkout v<version>
./bootstrap/install.sh --allow-downgrade root@<ip>
```

On another computer, use `--admin-user` and the Tailscale address, as [above](#when-the-machines-setup-changes-too).

When the older version cannot read the database, the command ends with an error and the newer Fleet comes back. The setup of the machine is then the older one. Repair that by running the installer again from the newer version. In both cases, `git switch master` brings your clone back, and updates work from there.

## Restoring a backup

Fleet makes a backup every night, and before every update. **Settings > Schedules** has the time. They are in **Settings > Backups**, where **Back up now** makes one at once. They are on the same disk as Fleet, so keep a copy somewhere else too.

**Everything that was changed after the backup is lost.** Fleet saves the present database first, so you can go back to it in the same way.

**You:** choose a file from this list:

```sh On the central machine
sudo ls /var/lib/fleet/app/data/backups
```

Then give its name:

```sh On the central machine
sudo fleet restore <file>
```

For a copy from another place, bring it to the machine and give its path. Any name will do:

```sh On the central machine
sudo fleet restore ./my-copy.sqlite
```

For a new machine in place of a broken one, read [Building Fleet's own machine again](without-fleet.md#building-fleets-own-machine-again).

## Restoring Pulse

When Pulse is installed, it gets a backup of its own each time, with its history and settings. Pulse is away for a few seconds then. They are in **Settings > Backups** too. **Keep a copy of them like a password:** they hold the keys that you gave to Pulse.

**You:** choose a file:

```sh On the central machine
sudo ls /var/lib/fleet/pulse-backups
```

Give its name. Only Pulse goes back, and Fleet stays as it is:

```sh On the central machine
sudo fleet restore <file>
```

An agent that you installed after that backup must be installed again: open the machine, then the tab **Usage**.

## After a restore

A machine whose setup ran while the backup was made now shows **Setup failed**. The restore changed nothing on the machine itself. **You:** open its last setup on the tab **Jobs** of its page and press **Run again**. It repeats only what the backup does not know as done.

When that job fails with "Permission denied", the setup had gone further than the backup knows, and `root` is turned off. **You:** press **Set up** on the page of the machine. Choose **With Fleet's key**, enter your own user and the port 5822, and go on as in a first setup. When public SSH is closed too, press **Use a different address** first and enter the Tailscale address of the machine.
