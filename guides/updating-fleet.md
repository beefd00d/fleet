---
title: Updating Fleet and going back
version: 1.0.1
created: 2026-12-30 06:45 CST
modified: 2026-12-30 09:18 CST
tested:
tested_versions:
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
- It takes 5 to 20 minutes, changes only what is different, and also installs the newest Fleet.
- It stops when a job runs. Wait for the job, and run it again.

## Going back

**You:** press the button that begins with **Go back to** in **Settings > Updates**, and confirm with **Go back**. It is there for 7 days after an update, and goes back one version only.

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

To put back a backup, choose one from this list, and give only its file name. Everything after it is lost:

```sh On the central machine
sudo ls /var/lib/fleet/app/data/backups
sudo fleet restore <file>
```

To install an older version on purpose, take that version in your clone and allow it. This keeps the database:

```sh On your computer
git checkout v<version>
./bootstrap/install.sh --allow-downgrade root@<ip>
```

On another computer, use `--admin-user` and the Tailscale address, as [above](#when-the-machines-setup-changes-too).

When the older version cannot read the database, the command ends with an error and the newer Fleet comes back. The setup of the machine is then the older one. Repair that by running the installer again from the newer version. In both cases, `git switch master` brings your clone back, and updates work from there.
