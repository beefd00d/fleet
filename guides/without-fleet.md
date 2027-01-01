---
title: Setting up a machine without Fleet
version: 1.8.0
created: 2026-12-30 06:45 CST
modified: 2027-01-01 16:27 CST
tested: 2026-12-30
tested_versions: Ubuntu 24.04 and Debian 13
tested_limits: A key was used instead of the Tailscale sign-in link. IPv6 and a computer with macOS were not tested. The way public SSH reopens automatically was changed after this test, and so were the commands that copy the old secret and put it in place.
---

This guide is for setting up a machine before Fleet exists, or when Fleet is gone. Keep a copy of it outside Fleet.

**Your part:** one command for one machine, or a small file for several.

## One machine

1. **You:** in your clone of Fleet, run this. It asks the same questions as the Fleet installation, and also for role codes. Only `app` and `prx` open ports 80 and 443. It does not install Fleet or the Dokploy panel.
   ```sh On your computer
   ./bootstrap/install.sh --machine-only root@<ip>
   ```
   Add `-p` and the port if SSH is not on port 22.
2. **You:** open the link that it prints, to add the machine to your tailnet. Then choose **Disable key expiry** in the menu of the machine in Tailscale's [list of machines](https://login.tailscale.com/admin/machines). Otherwise, it leaves the tailnet after about 6 months, and if public SSH is closed, you can log in only at the console.
3. **You:** save the console password if you like. It is shown only once. If you do not save it, set another one with `sudo passwd alex` on the machine before you need it.
4. **You:** close public SSH once you can log in over Tailscale:
   ```sh On your computer
   ./bootstrap/install.sh --lockdown atlas
   ```

Do not use this on a Proxmox node. The installer stops on one.

## Several machines at once

1. **You:** install Python 3.12, 3.13 or 3.14. With 3.15, `ansible-galaxy` crashes. Then install the tools at the tested versions, and create your list of machines. Use your Python version in the second line:
   ```sh On your computer
   cd bootstrap
   python3.13 -m venv ~/.venvs/fleet && . ~/.venvs/fleet/bin/activate
   pip install --require-hashes -r requirements.txt
   ansible-galaxy collection install --no-deps -r requirements.yml
   cp hosts.example.yml hosts.yml
   ```
2. **You:** fill in `hosts.yml`: for each machine its address, port, user, name and roles.
3. **You:** log in to each machine once, so that your computer knows its host key. Compare the fingerprint, and answer `yes`:
   ```sh On your computer
   ssh root@<ip>
   ```
4. **You:** check what would change, then apply it:
   ```sh On your computer
   ansible-playbook -i hosts.yml machine.yml --check --diff
   ansible-playbook -i hosts.yml machine.yml
   ```
   The first command changes nothing. On a new machine, its output is incomplete, because later steps need what earlier ones install: it says "No preview" where it leaves something out. A red error with "...ignoring" after it is normal there. The second command prints a link for each machine. Open it within 15 minutes, to add the machine to your tailnet, and turn off its key expiry as above.
5. **You:** in `hosts.yml`, change the user to your own and the port to 5822. `root` can no longer log in.
6. **You:** if you like, log in to each machine and read the console password with `sudo cat /run/fleet/console-password`. It is gone after the next restart. `sudo passwd alex` sets a new one.
7. **You:** close public SSH. In `hosts.yml`, change the address to the Tailscale address of the machine. Log in once at that address too, because your computer does not know it yet. Then run the second command for one machine at a time:
   ```sh On your computer
   ssh -p 5822 alex@<tailnet address>
   ```
   ```sh On your computer
   ansible-playbook -i hosts.yml machine.yml --tags lockdown --limit atlas
   ```
   The machine restarts, and reopens SSH after 15 minutes at the latest, unless you log in over Tailscale and confirm the change before that:
   ```sh On the machine
   sudo fleet-rollback confirm lockdown
   ```

## A machine at home

The lockdown also closes SSH from your home network, unless that network is set on the machine. **You:** before the lockdown, set `fleet_hosting: home` and `fleet_home_network`, such as `192.0.2.0/24`. For one machine, they go into `/etc/fleet/bootstrap.yml` on the machine, and for several into `hosts.yml`.

## Afterwards

**You:** when Fleet is running again, choose **Add a machine** and enter the address. Do not press **Set up** on a machine that is in use: the setup is for new machines.

## Rebuilding the Fleet host

The Fleet host is the machine that Fleet runs on. To rebuild it, you need your own copy of three things from the old machine: a backup of the database, the folder with Fleet's SSH keys, and the file with the secret that decrypts them. The backups that Fleet makes contain only the first. Without the other two, Fleet creates new SSH keys and cannot log in to the machines it set up before.

**Make the copy now, while the machine still works.** Repeat it after you set up more machines. Only `root` can read these files, so `sudo` packs them:

```sh On your computer
umask 077
ssh -p 5822 alex@atlas 'sudo fleet backup >&2; sudo tar -C / -cz var/lib/fleet/app/data/backups var/lib/fleet/app/data/keys etc/fleet/private/secret-key.env' > fleet-copy.tar.gz
```

The first line of the output must begin with "Saved" and end with `.sqlite`. An error about Pulse after it does not matter for this copy.

If `tar` says that `secret-key.env` does not exist, run the installer of Fleet 0.2.0 or newer first, and make the copy again.

If Pulse is installed, also copy its backups, which contain its history, settings and keys:

```sh On your computer
umask 077
ssh -p 5822 alex@atlas 'sudo tar -C / -cz var/lib/fleet/pulse-backups' > pulse-copy.tar.gz
```

**Protect these files like a password.** Anyone who has the first one can log in to all your machines.

1. **You:** turn off the old machine, so that two of them never run at the same time, and delete it in Tailscale's [list of machines](https://login.tailscale.com/admin/machines).
2. **You:** install Fleet on the new one as in [Installing Fleet](installing-fleet.md). Give it the same name and location as the old one, because the database contains them.
3. **You:** copy the file to it. The first line makes your computer forget the old machine, which had the same name. Then `ssh` asks for the fingerprint of the new one:
   ```sh On your computer
   ssh-keygen -R '[atlas]:5822'
   ssh -p 5822 alex@atlas 'mkdir -m 700 old && tar -C old -xz' < fleet-copy.tar.gz
   ```
4. **You:** replace the new keys and the new secret with the old ones. Copy the whole command in one piece:
   ```sh On the Fleet host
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
   It also deletes the second copy of the new secret, which the installer creates again from the old one.

   It must end with "The old keys and the old secret are in place." If that line is missing, run it again. Otherwise, Fleet cannot decrypt the old keys and cannot log in to your machines.
5. **You:** run the same installer command again, so that Fleet starts with them.
6. **You:** find the newest backup in the copy:
   ```sh On the Fleet host
   ls -t old/var/lib/fleet/app/data/backups
   ```
   Restore it. If that works, this also deletes the copy on the machine:
   ```sh On the Fleet host
   sudo fleet restore old/var/lib/fleet/app/data/backups/<file> && rm -r old
   ```
   If a machine now shows **Setup failed**, read [After a restore](updating-fleet.md#after-a-restore).
7. **You:** enter again what the backups and your copy do not contain, because Fleet keeps it in separate files:

   | What | Where | Until then |
   |---|---|---|
   | The Tailscale OAuth client. Also give the new machine its tag: [Tailscale](first-run-setup.md#tailscale) | **Settings > Integrations** | A setup does not add machines to your tailnet, and Fleet does not see which machines are online |
   | The Porkbun API keys | **Settings > Integrations** | Fleet does not read or change DNS names |
   | The addresses for notifications | **Settings > Notifications** | Fleet does not send you any messages, even for a critical finding |
   | The Pulse access, only if you entered it yourself. The installer creates its own with `--pulse` | **Settings > Integrations** | Fleet does not read load, disks or traffic |
   | The API key of each TrueNAS system that has one in Fleet | The machine's **TrueNAS** tab | Fleet has only the data from Pulse |
   | The access to each Proxmox node, which a setup creates | **Run again** in the last setup of the node, on its **Jobs** tab | Fleet cannot add the node to Pulse. What Fleet reads itself still works |
8. **You:** if the old machine had Pulse, install it with `--pulse`, as shown in **Settings > Integrations**. Then copy its backup to the machine and restore the newest file:
   ```sh On your computer
   ssh -p 5822 alex@atlas 'mkdir -m 700 old && tar -C old -xz' < pulse-copy.tar.gz
   ```
   ```sh On the Fleet host
   ls -t old/var/lib/fleet/pulse-backups
   ```
   ```sh On the Fleet host
   sudo fleet restore old/var/lib/fleet/pulse-backups/<file> && rm -r old
   ```
