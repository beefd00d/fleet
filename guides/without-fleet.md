---
title: Setting up a machine without Fleet
version: 1.0.0
created: 2026-12-30 06:45 CST
modified: 2026-12-30 06:45 CST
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
2. **You:** open the link that it prints, to add the machine to your tailnet.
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
   On a new machine the first one is not complete, because later steps need what earlier ones install. The second one prints a link for each machine. Open it within 15 minutes, to add the machine to your tailnet.
4. **You:** in `hosts.yml`, change the user to your own and the port to 5822. `root` cannot log in any more.
5. **You:** log in to each machine and read the console password with `sudo cat /run/fleet/console-password`. It is gone after the next restart.
6. **You:** close public SSH. In `hosts.yml`, change the address to the Tailscale address of the machine. Then run this for one machine at a time:
   ```sh On your computer
   ansible-playbook -i hosts.yml machine.yml --tags lockdown --limit atlas
   ```
   The machine restarts and opens SSH again after 5 minutes, unless you log in over Tailscale and confirm it before that:
   ```sh On the machine
   sudo fleet-rollback confirm lockdown
   ```

## Afterwards

**You:** when Fleet runs again, choose **Add a machine** and enter the address. Do not press **Set up** on a machine that is in use: the setup is for new machines.

## Building Fleet's own machine again

Turn the old one off first, so that two of them never run at once. Install Fleet on the new one as in [Installing Fleet](installing-fleet.md). Then put your copy of the database into its folder of backups, under the name that it had, and restore it:

```sh On the central machine
sudo cp <file> /var/lib/fleet/app/data/backups/
sudo chown 1000:1000 /var/lib/fleet/app/data/backups/<file>
sudo fleet restore <file>
```

Enter the client of Tailscale and the keys of Porkbun again, because the backups do not have them. They also do not have Fleet's own SSH keys. Without a copy of `/var/lib/fleet/app/data/keys/` and of the line `FLEET_SECRET_KEY` in `/opt/fleet/settings.env`, Fleet makes new ones and cannot log in to the machines it set up before.
