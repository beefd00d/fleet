---
title: Setting up a machine without Fleet
version: 1.1.0
created: 2026-12-30 06:45 CST
modified: 2026-12-30 10:24 CST
tested:
tested_versions:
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
3. **You:** save the console password that it shows once.
4. **You:** close public SSH when you can log in over Tailscale:
   ```sh On your computer
   ./bootstrap/install.sh --lockdown atlas
   ```

Do not use this on a Proxmox node. The installer stops there.

## Several machines at once

1. **You:** install Python 3.12 or newer, then get the tools at the tested versions and make your list of machines:
   ```sh On your computer
   cd bootstrap
   python3 -m venv ~/.venvs/fleet && . ~/.venvs/fleet/bin/activate
   pip install --require-hashes -r requirements.txt
   ansible-galaxy collection install --no-deps -r requirements.yml
   cp hosts.example.yml hosts.yml
   ```
2. **You:** fill in `hosts.yml`: for each machine its address, port, user, name and roles.
3. **You:** look at what would change, then do it:
   ```sh On your computer
   ansible-playbook -i hosts.yml machine.yml --check --diff
   ansible-playbook -i hosts.yml machine.yml
   ```
   On a new machine the first one is not complete, because later steps need what earlier ones install. The second one prints a link for each machine. Open it within 15 minutes, to add the machine to your tailnet, and turn off its key expiry as above.
4. **You:** in `hosts.yml`, change the user to your own and the port to 5822. `root` cannot log in any more.
5. **You:** log in to each machine and read the console password with `sudo cat /run/fleet/console-password`. It is gone after the next restart.
6. **You:** close public SSH. In `hosts.yml`, change the address to the Tailscale address of the machine. Then run this for one machine at a time:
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

You need your own copy of three things from the old machine: a backup of the database, the folder `/var/lib/fleet/app/data/keys/` and the file `/opt/fleet/settings.env`. The backups that Fleet makes hold only the first. Without the other two, Fleet makes new SSH keys and cannot log in to the machines it set up before.

1. **You:** turn the old machine off, so that two of them never run at once, and delete it in Tailscale.
2. **You:** install Fleet on the new one as in [Installing Fleet](installing-fleet.md).
3. **You:** put the old files back. Copy the files of the old `keys` folder over the new ones, and in the new `/opt/fleet/settings.env` replace the line with `SECRET_KEY` in its name by the old line. Then give the keys to Fleet:
   ```sh On the central machine
   sudo chown -R 1000:1000 /var/lib/fleet/app/data/keys
   ```
4. **You:** run the same command of the installer again, so that Fleet starts with them.
5. **You:** restore the database as below.
6. **You:** enter the client of Tailscale and the keys of Porkbun again, because the backups do not have them, and give the new machine its tag: [Tailscale](first-run-setup.md#tailscale).

This has not been tried as a whole. To restore the database, put your copy of the database into its folder of backups, under the name that it had, and restore it:

```sh On the central machine
sudo cp <file> /var/lib/fleet/app/data/backups/
sudo chown 1000:1000 /var/lib/fleet/app/data/backups/<file>
sudo fleet restore <file>
```
