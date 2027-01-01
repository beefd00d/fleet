---
title: A machine whose SSH does not work
version: 1.5.0
created: 2026-12-30 06:45 CST
modified: 2026-12-31 08:33 CST
tested: 2026-12-30
tested_versions: Ubuntu 24.04, Debian 13 and Proxmox VE 9
tested_limits: The machines were virtual ones on a private network, and a key took the place of the sign-in link of Tailscale. IPv6 was not tested.
---

**Your part:** open the machine's console, paste one command, press two buttons. Fleet then continues over Tailscale.

If a rented machine is on your tailnet already, you need no console: press **Set up**, then **Use a different address**, and enter its Tailscale address. For one at home, press **Set up** and go on with step 5.

Use this when Fleet cannot reach SSH on the public address, and for the first machine at home, which Fleet cannot reach from outside. The others there need none of this: [Machines at home](machines-at-home.md#the-others). For a Proxmox node read [below](#a-proxmox-node).

## Before you start

- **The Tailscale client:** it is in **Settings > Integrations**. Fleet makes the key with it.
- **The rule for Tailscale SSH:** it is in your Tailscale policy, and the central machine has the tag `tag:fleet`. You do this once: [Tailscale](first-run-setup.md#tailscale).
- **A login at the console.** At a provider it is often called VNC, noVNC, KVM or IPMI. At home, use a keyboard and a screen. When you have no password, look for a reset in the provider's panel, or reinstall the machine when it is new.
- **The internet:** the machine reaches it, and has `curl`. When `curl` is missing, install it with `apt-get install curl`.

## Steps

1. **You:** add the machine in Fleet if it is not there yet. For one at home, answer **Is it rented or at home?** with **At home**. It needs no public address.
2. **You:** press **Set up** on its page. A machine at home shows the next steps at once. For any other, choose **SSH does not work on this machine**, or **Connect without SSH** when Fleet knows no address of the machine.
3. **You:** log in at the console, as `root` or as a user with sudo.
4. **You:** under "1. Join your tailnet", press **Create the command** and paste it into the console. It looks like this, with a key that works once and for an hour:
   ```sh In the provider's console
   curl -fsSL https://tailscale.com/install.sh | sh && $(command -v sudo) tailscale up --ssh --hostname=atlas --auth-key=<key>
   ```
   In the middle it can ask for the password of your user, for sudo. Type it and press Enter. Nothing shows while you type.

   **When the console cannot paste:** type these two instead, without `sudo` when you are `root`. The second one prints a link. Open it on your own computer and approve the machine, with an account that owns `tag:server` in your policy.
   ```sh In the provider's console
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up --ssh --hostname=atlas --advertise-tags=tag:server
   ```
5. **You:** under "2. Find the machine", press **Find it on the tailnet**.

   When Fleet does not find it, open **Use an address instead**. Run `tailscale ip -4` at the console, press **Enter the Tailscale address**, enter what it shows, and then press the button that begins with **Use**.
6. **You:** the form for the connection opens. **With Tailscale SSH, without a password or key** is chosen, with port 22 and `root`. Press **Continue**.
7. **You:** compare the fingerprint. One of the lines that this prints must have the same `SHA256:` text. Then press **Continue**.
   ```sh In the provider's console
   $(command -v sudo) sh -c 'for F in /etc/ssh/ssh_host_*_key.pub /var/lib/tailscale/ssh/ssh_host_*_key; do [ ! -e $F ] || ssh-keygen -lf $F; done'
   ```
8. **You:** read what Fleet will do, and press **Set up atlas**. From here on it is the same as for any other machine: [Adding a new VPS](adding-a-new-vps.md#start-it).

## If something goes wrong

- **The command cannot download anything:** the network of the machine is broken. Send your provider what these print:
  ```sh In the provider's console
  ip addr
  ping -c 3 1.1.1.1
  ```
- **The key was used or is older than an hour:** press **Create another command**.
- **Fleet does not find the machine:** its name in Tailscale must be the one in Fleet. Use the address instead.
- **Tailscale refuses the login:** the rule is missing in your policy, or a tag is missing. Fleet shows the rule. The central machine needs `tag:fleet`, and this one `tag:server`. Then press **Try again**.
- **Tailscale SSH is off on the machine:** run this at the console, then press **Try again**:
  ```sh In the provider's console
  $(command -v sudo) tailscale set --ssh
  ```
- **At home:** Fleet leaves SSH open in your home network, because it is a way back in. The router blocks the internet.
- **Public SSH of a rented machine stays open after the setup:** the Tailscale client was missing. Enter it, then press **Run again** on the page of the job.

## A Proxmox node

Fleet does not use Tailscale SSH there, because Proxmox needs its own SSH server on port 22. The command has no `--ssh`. It also goes on when Proxmox's paid package sources refuse the node:

```sh On the node, as root
curl -fsSL https://tailscale.com/install.sh | sh || $(command -v sudo) apt-get install -y tailscale && $(command -v sudo) tailscale up --hostname=atlas --auth-key=<key>
```

**When the console cannot paste:** type these two:

```sh On the node, as root
curl -fsSL https://tailscale.com/install.sh | sh || apt-get install -y tailscale
tailscale up --hostname=atlas --advertise-tags=tag:server
```

Without a subscription, both print errors with `enterprise.proxmox.com` and `401 Unauthorized`. They are normal. Nothing about the package sources of Proxmox is changed here: the setup does that later.

Fleet then logs in over Tailscale with a password or with its key, on the port where SSH listens: 22, or 5822 after Fleet has set up the node. On a new node choose **With a password**: Fleet's key is chosen first, and the node does not have it yet. Change **User** and the port in the form when they are different.
