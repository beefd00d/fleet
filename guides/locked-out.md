---
title: Locked out
version: 1.5.0
created: 2026-12-30 06:45 CST
modified: 2027-01-01 16:38 CST
tested:
tested_versions:
---

**Keep a copy of this guide outside Fleet.** You need it most when Fleet does not respond. **Download all guides** on the **Guides** page puts all of them in one file.

`alex`, `atlas` and `<tailnet address>` stand for your user, the machine, and its address in Tailscale, which starts with `100.`.

## Try these in order

1. Did you close public SSH just now? Wait 5 minutes. The machine reopens it automatically, unless a login confirmed that access still works. If it does not, or if the job or the installer was interrupted, wait 15 minutes. This also works with a full disk. Then log in on the public address. If you closed ports 22 and 5822 in the provider's firewall, open them there first:
   ```sh On your computer
   ssh -p 5822 alex@<ip>
   ```
2. Is your own computer connected? Run `tailscale status`.
3. Do other machines respond? If none does, the problem is on your side, or Tailscale has an outage: check [status.tailscale.com](https://status.tailscale.com).
4. Try the address and the other port. Port 5822 needs your key and does not depend on Tailscale's SSH rules:
   ```sh On your computer
   ssh -p 5822 alex@<tailnet address>
   ```
5. Check the machine in the [Tailscale admin console](https://login.tailscale.com/admin/machines). Is it connected, and is its key still valid? Has the policy changed? You can undo that there.

## Use the console

1. **You:** open the provider's console, often called VNC, noVNC, KVM or IPMI. At home, connect a keyboard and a screen. Log in as `alex` with the console password.
2. **You:** restart Tailscale and check its status:
   ```sh In the provider's console
   sudo systemctl restart tailscaled && tailscale status
   ```
   If you can log in again, you are done.
3. **You:** if it says that it is logged out, sign in again. This prints a link. Open it on your own computer:
   ```sh In the provider's console
   sudo tailscale up --reset --ssh --hostname=atlas --advertise-tags=tag:server
   ```
   For the Fleet host, the machine that Fleet runs on, use `tag:fleet` instead of `tag:server`. On a Proxmox node, use `--accept-dns=false` instead of `--ssh`. If Tailscale refuses the tag, leave out `--advertise-tags` and its value, and turn off key expiry for the machine in the admin console afterwards.

   If Tailscale treats the machine as new, it gets a new address, and `-1` after its name. Delete the old entry in the admin console, and then give the new one the original name there.
4. **You:** if Tailscale cannot be fixed quickly, open public SSH again. This does not need a network:
   ```sh In the provider's console
   sudo fleet-restore-ssh
   ```
   SSH then responds on the public address, on ports 22 and 5822, with your key, unless the provider's firewall blocks them. This also works with a full disk. The firewall is as it was before public SSH was closed. Rules added since then are gone.

## No console password

Start the machine in the provider's rescue system, mount its disk and set a password for your user. At home, use a USB stick with a live system.

Set one before you need it, on every machine: `sudo passwd alex`. The installer shows one only once and does not require you to save it, and Fleet does not show any.

## A Proxmox node

A Proxmox node does not have `fleet-restore-ssh`. **You:** log in as `root` with its password in the provider's console, and run:

```sh In the provider's console
pvesh set /cluster/firewall/options --enable 0
rm /etc/ssh/sshd_config.d/00-fleet.conf && systemctl reload ssh
```

The first line opens the panel and SSH to the internet again. The second line allows passwords over SSH again.

## The machine responds, but new connections fail

This happens when a firewall reload was interrupted. Log in over Tailscale and run this before the next restart. Otherwise, the machine can start with every port open:

```sh On the machine
sudo fleet-audit --ssh-after-load
```

Load the firewall again only if it says `closed`. Otherwise, it names the line in a file to remove first:

```sh On the machine
sudo ufw --force enable && sudo ufw reload
```

## The disk is full

Logins can then fail. In the console, check how full the disk is and what takes up the most space:

```sh In the provider's console
df -h /
sudo du -xh --max-depth=3 / | sort -h | tail -20
```

- **Large folders in `/var/lib/docker` or `/var/lib/containerd`:** see what Docker uses. The second command removes only leftovers from building images:
  ```sh In the provider's console
  sudo docker system df
  ```
  ```sh In the provider's console
  sudo docker builder prune
  ```
- **A large `/var/log/journal`:** this keeps the newest 200 MB. It does not free any space if the journal is smaller:
  ```sh In the provider's console
  sudo journalctl --vacuum-size=200M
  ```
- **A large folder of your own:** delete what you do not need from it.

## Afterwards

1. **You:** fix Tailscale.
2. **You:** run the setup again, because Fleet's newer rules are gone too. For a machine that Fleet set up, open its last setup on its **Jobs** tab and press **Run again**. If the machine has a new address in Tailscale, this fails after 10 minutes, because Fleet still uses the old one. Then press **Set up** on the machine's page, and log in as your own user on the public address, on port 5822, with Fleet's key. If you did not open public SSH again, choose the new Tailscale address there instead: **SSH does not work on this machine**, then **Find it on the tailnet**. In the form, choose **With Fleet's key** and enter your own user. The port changes to 5822 automatically. A machine at home shows **Find it on the tailnet** right away. For the Fleet host, run this in the folder from which you installed Fleet:
   ```sh On your computer
   ./bootstrap/install.sh root@<ip>
   ```
3. **You:** close public SSH again. Fleet tries SSH from outside every hour, so the machine's page may say "closed" until then. It tries IPv6 only if you have chosen a machine for that in **Settings > Checks**. Press **Check it now**, then **Close public SSH**. A successful setup of a rented machine has already done this. Public SSH on the Fleet host is closed from your workstation: [Closing public SSH](closing-public-ssh.md#the-fleet-host).
