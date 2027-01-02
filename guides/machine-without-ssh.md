---
title: A machine whose SSH does not work
version: 1.6.0
created: 2026-12-30 06:45 CST
modified: 2027-01-01 16:38 CST
tested: 2026-12-30
tested_versions: Ubuntu 24.04, Debian 13 and Proxmox VE 9
tested_limits: The machines were virtual ones on a private network, and a key was used instead of the Tailscale sign-in link. IPv6 was not tested.
---

**Your part:** open the machine's console, paste one command and press two buttons. Fleet then continues over Tailscale.

If a rented machine is already on your tailnet, you do not need the console: press **Set up**, then **Use a different address**, and enter its Tailscale address. For one at home, press **Set up** and continue with step 5.

Use this guide if Fleet cannot reach SSH on the public address, and for the first machine at home, which Fleet cannot reach from outside. The other machines there do not need this: [Machines at home](machines-at-home.md#the-others). For a Proxmox node, read [below](#a-proxmox-node).

## Before you start

- **The Tailscale OAuth client:** enter it in **Settings > Integrations**. Fleet uses it to create the key.
- **The Tailscale SSH rule:** it must be in your Tailscale policy, and the Fleet host, the machine that Fleet runs on, must have the tag `tag:fleet`. You do this once: [Tailscale](first-run-setup.md#tailscale).
- **A login at the console.** At a provider, the console is often called VNC, noVNC, KVM or IPMI. At home, use a keyboard and a screen. If you do not have a password, look for a reset in the provider's panel, or reinstall the machine if it is new.
- **Internet access:** the machine needs it, and `curl`. If `curl` is missing, install it with `apt-get install curl`.

## Steps

1. **You:** add the machine in Fleet if it is not there yet. For one at home, answer **Is it rented or at home?** with **At home**. It does not need a public address.
2. **You:** press **Set up** on its page. A machine at home shows the next steps right away. For any other machine, choose **SSH does not work on this machine**, or **Connect without SSH** if Fleet does not know an address of the machine.
3. **You:** log in at the console, as `root` or as a user with sudo.
4. **You:** under "1. Join your tailnet", press **Create the command** and paste it into the console. It looks like this, with a key that works only once and expires after an hour:
   ```sh In the provider's console
   curl -fsSL https://tailscale.com/install.sh | sh && $(command -v sudo) tailscale up --ssh --hostname=atlas --auth-key=<key>
   ```
   It may ask for your user's password for sudo. Type it and press Enter. Nothing is shown while you type.

   **If you cannot paste into the console:** type these two instead, without `sudo` if you are `root`. The second one prints a link. Open it on your own computer and approve the machine, with an account that owns `tag:server` in your policy.
   ```sh In the provider's console
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up --ssh --hostname=atlas --advertise-tags=tag:server
   ```
5. **You:** under "2. Find the machine", press **Find it on the tailnet**.

   If Fleet does not find it, open **Use an address instead**. Run `tailscale ip -4` at the console, press **Enter the Tailscale address**, enter the address it shows, and then press the button that begins with **Use**.
6. **You:** the connection form opens. **With Tailscale SSH, without a password or key** is selected, with port 22 and `root`. Press **Continue**.
7. **You:** compare the fingerprint. One of the lines that this prints must have the same `SHA256:` text. Then press **Continue**.
   ```sh In the provider's console
   $(command -v sudo) sh -c 'for F in /etc/ssh/ssh_host_*_key.pub /var/lib/tailscale/ssh/ssh_host_*_key; do [ ! -e $F ] || ssh-keygen -lf $F; done'
   ```
8. **You:** read what Fleet will do, and press **Set up atlas**. From here on, it is the same as for any other machine: [Adding a new VPS](adding-a-new-vps.md#start-it).

## If something goes wrong

- **The command cannot download anything:** the machine's network does not work. Send your provider the output of these:
  ```sh In the provider's console
  ip addr
  ping -c 3 1.1.1.1
  ```
- **The key was already used or is older than an hour:** press **Create another command**.
- **Fleet does not find the machine:** its name in Tailscale must match its name in Fleet. Use the address instead.
- **Tailscale refuses the login:** the rule is missing from your policy, or a tag is missing. Fleet shows the rule. The Fleet host needs `tag:fleet`, and this machine `tag:server`. Then press **Try again**.
- **Tailscale SSH is off on the machine:** run this at the console, then press **Try again**:
  ```sh In the provider's console
  $(command -v sudo) tailscale set --ssh
  ```
- **At home:** Fleet leaves SSH open in your home network, as another way to log in. The router blocks the internet.
- **Public SSH of a rented machine stays open after the setup:** the Tailscale OAuth client was missing. Enter it, then press **Run again** on the job's page.

## A Proxmox node

Fleet does not use Tailscale SSH there, because Proxmox needs its own SSH server on port 22. The command does not include `--ssh`. It also continues if Proxmox's paid package repositories refuse the node:

```sh On the node, as root
curl -fsSL https://tailscale.com/install.sh | sh || $(command -v sudo) apt-get install -y tailscale && $(command -v sudo) tailscale up --hostname=atlas --auth-key=<key>
```

**If you cannot paste into the console:** type these two:

```sh On the node, as root
curl -fsSL https://tailscale.com/install.sh | sh || apt-get install -y tailscale
tailscale up --hostname=atlas --advertise-tags=tag:server
```

Without a subscription, both print errors with `enterprise.proxmox.com` and `401 Unauthorized`. This is normal. Nothing about Proxmox's package repositories is changed here: the setup does that later.

Fleet then logs in over Tailscale with a password or with its key, on the port where SSH listens: 22, or 5822 after Fleet has set up the node. On a new node, choose **With a password**: Fleet's key is selected by default, and the node does not have it yet. Change **User** and the port in the form if they differ.
