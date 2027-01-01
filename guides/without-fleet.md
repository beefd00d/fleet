---
title: Setting up a machine without Fleet
version: 1.7.0
created: 2026-12-30 06:45 CST
modified: 2026-12-31 18:50 CST
tested: 2026-12-30
tested_versions: Ubuntu 24.04 and Debian 13
tested_limits: A key took the place of the sign-in link of Tailscale. IPv6 and a computer with macOS were not tested. The way in which public SSH opens again by itself was changed after this test, and so were the commands that copy the old secret and put it in place.
---

For setting up a machine before Fleet exists, or when Fleet is gone. Keep a copy of this guide outside Fleet.

**Your part:** one command for one machine, or a small file for several.

## One machine

1. **You:** in your clone of Fleet, run this. It asks the same questions as the installation of Fleet, and also for role codes. Only `app` and `prx` open ports 80 and 443. It leaves out Fleet and the panel of Dokploy.
   ```sh On your computer
   ./bootstrap/install.sh --machine-only root@<ip>
   ```
   Add `-p` and the port when SSH is not on 22.
2. **You:** open the link that it prints, to add the machine to your tailnet. Then choose **Disable key expiry** in the menu of the machine in Tailscale's [list of machines](https://login.tailscale.com/admin/machines). Otherwise it leaves the tailnet after about 6 months, and with public SSH closed only the console is left.
3. **You:** save the console password that it shows once, if you like. Without it, set another with `sudo passwd alex` on the machine, before you need it.
4. **You:** close public SSH when you can log in over Tailscale:
   ```sh On your computer
   ./bootstrap/install.sh --lockdown atlas
   ```

Do not use this on a Proxmox node. The installer stops there.

## Several machines at once

1. **You:** install Python 3.12, 3.13 or 3.14. With 3.15, `ansible-galaxy` crashes. Then get the tools at the tested versions, and make your list of machines. Write the number of your version in the second line:
   ```sh On your computer
   cd bootstrap
   python3.13 -m venv ~/.venvs/fleet && . ~/.venvs/fleet/bin/activate
   pip install --require-hashes -r requirements.txt
   ansible-galaxy collection install --no-deps -r requirements.yml
   cp hosts.example.yml hosts.yml
   ```
2. **You:** fill in `hosts.yml`: for each machine its address, port, user, name and roles.
3. **You:** log in to each machine once, so that your computer knows it. Compare the fingerprint, and answer `yes`:
   ```sh On your computer
   ssh root@<ip>
   ```
4. **You:** look at what would change, then do it:
   ```sh On your computer
   ansible-playbook -i hosts.yml machine.yml --check --diff
   ansible-playbook -i hosts.yml machine.yml
   ```
   The first one changes nothing. On a new machine it is not complete, because later steps need what earlier ones install: it says "No preview" where it leaves something out. A red error with "...ignoring" after it is normal there. The second one prints a link for each machine. Open it within 15 minutes, to add the machine to your tailnet, and turn off its key expiry as above.
5. **You:** in `hosts.yml`, change the user to your own and the port to 5822. `root` cannot log in any more.
6. **You:** if you like, log in to each machine and read the console password with `sudo cat /run/fleet/console-password`. It is gone after the next restart, and `sudo passwd alex` sets another.
7. **You:** close public SSH. In `hosts.yml`, change the address to the Tailscale address of the machine. Log in once with that address too, because your computer does not know it yet. Then run the second command for one machine at a time:
   ```sh On your computer
   ssh -p 5822 alex@<tailnet address>
   ```
   ```sh On your computer
   ansible-playbook -i hosts.yml machine.yml --tags lockdown --limit atlas
   ```
   The machine restarts and opens SSH again after 15 minutes at the latest, unless you log in over Tailscale and confirm it before that:
   ```sh On the machine
   sudo fleet-rollback confirm lockdown
   ```

## A machine at home

The lockdown also closes SSH from your home network, unless the machine knows that network. **You:** before the lockdown, set `fleet_hosting: home` and `fleet_home_network`, such as `192.0.2.0/24`. For one machine they go into `/etc/fleet/bootstrap.yml` on the machine, and for several into `hosts.yml`.

## Afterwards

**You:** when Fleet runs again, choose **Add a machine** and enter the address. Do not press **Set up** on a machine that is in use: the setup is for new machines.

## Building Fleet's own machine again

You need your own copy of three things from the old machine: a backup of the database, the folder with Fleet's SSH keys, and the file with the secret that opens them. The backups that Fleet makes hold only the first. Without the other two, Fleet makes new SSH keys and cannot log in to the machines it set up before.

**Make the copy now, as long as the machine works.** Do it again after you set up more machines. Only `root` can read these files, so `sudo` packs them:

```sh On your computer
umask 077
ssh -p 5822 alex@atlas 'sudo fleet backup >&2; sudo tar -C / -cz var/lib/fleet/app/data/backups var/lib/fleet/app/data/keys etc/fleet/private/secret-key.env' > fleet-copy.tar.gz
```

The first line of the answer must begin with "Saved" and end with `.sqlite`. An error about Pulse after it does not matter for this copy.

If `tar` says that `secret-key.env` does not exist, run the installer of Fleet 0.2.0 or newer first, and make the copy again.

When Pulse is installed, also copy its backups, which hold its history, settings and keys:

```sh On your computer
umask 077
ssh -p 5822 alex@atlas 'sudo tar -C / -cz var/lib/fleet/pulse-backups' > pulse-copy.tar.gz
```

**Keep these files like a password.** Whoever has the first can log in to all your machines.

1. **You:** turn the old machine off, so that two of them never run at once, and delete it in Tailscale's [list of machines](https://login.tailscale.com/admin/machines).
2. **You:** install Fleet on the new one as in [Installing Fleet](installing-fleet.md). Give it the same name and location as the old one, because the database has them.
3. **You:** bring the copy to it. The first line makes your computer forget the old machine, which had the same name. Then `ssh` asks for the fingerprint of the new one:
   ```sh On your computer
   ssh-keygen -R '[atlas]:5822'
   ssh -p 5822 alex@atlas 'mkdir -m 700 old && tar -C old -xz' < fleet-copy.tar.gz
   ```
4. **You:** put the old keys and the old secret in the place of the new ones. Copy all of it at once:
   ```sh On the central machine
   sudo sh -c '
     secret() { grep -hsE "^[A-Z_]*SECRET_KEY=.?[0-9a-f]{64}" $1/etc/fleet/private/secret-key.env $1/opt/fleet/settings.env | head -n 1; }
     keys=var/lib/fleet/app/data/keys
     [ -n "$(secret old)" ] &&
     install -o 1000 -g 1000 -m 600 old/$keys/* /$keys/ &&
     sed -i /SECRET_KEY=/d /opt/fleet/settings.env &&
     secret old >> /opt/fleet/settings.env &&
     rm -f /etc/fleet/private/secret-key.env &&
     diff -r old/$keys /$keys &&
     [ "$(secret old)" = "$(secret "")" ] &&
     echo "The old keys and the old secret are in place." ||
     echo "FAILED. Do not go on."'
   ```
   It also deletes the second copy of the new secret, which the installer makes again from the old one.

   It must end with "The old keys and the old secret are in place." Without that line, run it again. Fleet could not open the old keys otherwise, and could not log in to your machines.
5. **You:** run the same command of the installer again, so that Fleet starts with them.
6. **You:** find the newest backup of the copy:
   ```sh On the central machine
   ls -t old/var/lib/fleet/app/data/backups
   ```
   Restore it. When that works, this also deletes the copy on the machine:
   ```sh On the central machine
   sudo fleet restore old/var/lib/fleet/app/data/backups/<file> && rm -r old
   ```
   When a machine shows **Setup failed** now, read [After a restore](updating-fleet.md#after-a-restore).
7. **You:** enter again what the backups and your copy do not have, because Fleet keeps it in files of its own:

   | What | Where | Until then |
   |---|---|---|
   | The client of Tailscale. Also give the new machine its tag: [Tailscale](first-run-setup.md#tailscale) | **Settings > Integrations** | A setup joins no machine to your tailnet, and Fleet does not see which machines are online |
   | The keys of Porkbun | **Settings > Integrations** | Fleet reads and changes no names in DNS |
   | The addresses for notifications | **Settings > Notifications** | Fleet sends you no messages, also not about a critical finding |
   | The access to Pulse, only when you entered it yourself. The installer makes its own with `--pulse` | **Settings > Integrations** | Fleet reads no load, disks or traffic |
   | The key of each TrueNAS system that has one in Fleet | The tab **TrueNAS** of the machine | Fleet knows only what Pulse says about it |
   | The access to each Proxmox node, which a setup makes | **Run again** in the last setup of the node, on the tab **Jobs** of its page | Fleet cannot add the node to Pulse. What it reads itself goes on |
8. **You:** when the old machine had Pulse, install it with `--pulse`, as **Settings > Integrations** shows. Then bring its copy to the machine and restore the newest file:
   ```sh On your computer
   ssh -p 5822 alex@atlas 'mkdir -m 700 old && tar -C old -xz' < pulse-copy.tar.gz
   ```
   ```sh On the central machine
   ls -t old/var/lib/fleet/pulse-backups
   ```
   ```sh On the central machine
   sudo fleet restore old/var/lib/fleet/pulse-backups/<file> && rm -r old
   ```
