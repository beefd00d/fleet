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

1. **You:** in your clone of Fleet, run this. It asks the same questions as the installation of Fleet, and leaves out Fleet and the panel of Dokploy.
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

1. **You:** install Python and `pipx` or a virtual environment, then get the tools at the tested versions and make your list of machines:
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
   On a new machine the first one is not complete, because later steps need what earlier ones install.
4. **You:** in `hosts.yml`, change the user to your own and the port to 5822. `root` cannot log in any more.

## Afterwards

**You:** when Fleet runs again, choose **Add a machine** and enter the address. Do not press **Set up** on a machine that is in use: the setup is for new machines.

## Building Fleet's own machine again

Turn the old one off first, so that two of them never run at once. Install Fleet on the new one as in [Installing Fleet](installing-fleet.md), then put back a copy of the database with `sudo fleet restore`. The keys of the old machine are not in the backups.
