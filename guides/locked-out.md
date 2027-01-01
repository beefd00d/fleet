---
title: Locked out
version: 1.4.0
created: 2026-12-30 06:45 CST
modified: 2026-12-31 18:50 CST
tested:
tested_versions:
---

**Keep a copy of this guide outside Fleet.** You need it most when Fleet does not answer. **Download all guides** on the page **Guides** makes one file.

`alex`, `atlas` and `<tailnet address>` stand for your user, the machine, and its address in Tailscale, which starts with `100.`.

## Try these in order

1. Did you close public SSH just now? Wait 5 minutes. The machine opens it again by itself, unless somebody proved that they can still get in. When it does not, or when the job or the installer was cut off in the middle, wait 15 minutes. This works with a full disk too. Then log in on the public address. When you closed ports 22 and 5822 in the provider's firewall, open them there first:
   ```sh On your computer
   ssh -p 5822 alex@<ip>
   ```
2. Is your own computer connected? Run `tailscale status`.
3. Do other machines answer? If none does, the problem is on your side, or Tailscale has an outage: look at [status.tailscale.com](https://status.tailscale.com).
4. Try the address and the other port. Port 5822 needs your key and does not depend on Tailscale's rules for SSH:
   ```sh On your computer
   ssh -p 5822 alex@<tailnet address>
   ```
5. Look at the machine in the [Tailscale admin console](https://login.tailscale.com/admin/machines). Is it connected, and has its key not expired? Has the policy changed? You can undo that there.

## Use the console

1. **You:** open the provider's console, often called VNC, noVNC, KVM or IPMI. At home, connect a keyboard and a screen. Log in as `alex` with the console password.
2. **You:** restart Tailscale and look at it:
   ```sh In the provider's console
   sudo systemctl restart tailscaled && tailscale status
   ```
   If you can log in again, you are done.
3. **You:** if it says that it is logged out, sign in again. This prints a link. Open it on your own computer:
   ```sh In the provider's console
   sudo tailscale up --reset --ssh --hostname=atlas --advertise-tags=tag:server
   ```
   For the central machine, write `tag:fleet` in place of `tag:server`. On a Proxmox node, write `--accept-dns=false` in place of `--ssh`. When Tailscale refuses the tag, leave out `--advertise-tags` and what follows it, and turn off the key expiry of the machine in the admin console afterwards.

   When the machine is new for Tailscale, it gets another address, and `-1` behind its name. Delete the old entry in the admin console, and then give the new one its name back there.
4. **You:** if Tailscale cannot be repaired quickly, open public SSH again. This needs no network:
   ```sh In the provider's console
   sudo fleet-restore-ssh
   ```
   SSH then answers on the public address, on ports 22 and 5822, with your key, unless the provider's firewall blocks them. This works with a full disk too. The firewall is as it was before public SSH was closed. Rules that were added since then are gone.

## No console password

Start the machine in the provider's rescue system, mount its disk and set a password for your user. At home, use a USB stick with a live system.

Set one before you need it, on every machine: `sudo passwd alex`. The installer shows one only once and does not need you to save it, and Fleet shows none.

## A Proxmox node

It has no `fleet-restore-ssh`. **You:** log in as `root` with its password in the provider's console, and run:

```sh In the provider's console
pvesh set /cluster/firewall/options --enable 0
rm /etc/ssh/sshd_config.d/00-fleet.conf && systemctl reload ssh
```

The first line opens the panel and SSH to the internet again. The second one allows passwords over SSH again.

## The machine answers, but new connections fail

This happens when a reload of the firewall was cut off. Log in over Tailscale and run this before the next restart. Otherwise the machine can start with every port open:

```sh On the machine
sudo fleet-audit --ssh-after-load
```

Only when it says `closed`, load the firewall again. Otherwise it names the line of a file to take out first:

```sh On the machine
sudo ufw --force enable && sudo ufw reload
```

## The disk is full

Logins can fail then. In the console, see how full it is, and what is largest:

```sh In the provider's console
df -h /
sudo du -xh --max-depth=3 / | sort -h | tail -20
```

- **Large folders in `/var/lib/docker` or `/var/lib/containerd`:** see what Docker uses. The second command removes only what is left over from building images:
  ```sh In the provider's console
  sudo docker system df
  ```
  ```sh In the provider's console
  sudo docker builder prune
  ```
- **A large `/var/log/journal`:** this keeps the newest 200 MB. It frees nothing when the journal is smaller:
  ```sh In the provider's console
  sudo journalctl --vacuum-size=200M
  ```
- **A large folder of your own:** delete what you do not need in it.

## Afterwards

1. **You:** repair Tailscale.
2. **You:** run the setup again, because newer rules of Fleet are gone too. For a machine that Fleet set up, open its last setup on the tab **Jobs** of its page and press **Run again**. If the machine has a new address in Tailscale, this fails after 10 minutes, because Fleet looks for the old one. Then press **Set up** on the page of the machine, and log in as your own user on the public address, on port 5822, with Fleet's key. When you did not open public SSH again, choose the new Tailscale address there instead: **SSH does not work on this machine**, then **Find it on the tailnet**. In the form choose **With Fleet's key** and enter your own user. The port becomes 5822 by itself. A machine at home shows **Find it on the tailnet** at once. For the central machine, run this in the folder from which you installed Fleet:
   ```sh On your computer
   ./bootstrap/install.sh root@<ip>
   ```
3. **You:** close public SSH again. Fleet tries SSH from outside every hour, so the page of the machine can say "closed" until then. It tries IPv6 only when you have chosen a machine for that in **Settings > Checks**. Press **Check it now**, then **Close public SSH**. The setup of a rented machine has done this already when it ends well. The central machine is closed from your workstation: [Closing public SSH](closing-public-ssh.md#the-central-machine).
