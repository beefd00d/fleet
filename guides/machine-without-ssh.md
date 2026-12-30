---
title: A machine whose SSH does not work
version: 1.0.0
created: 2026-12-30 06:45 CST
modified: 2026-12-30 06:45 CST
tested:
tested_versions:
---

**Your part:** open the machine's console, paste three commands, press two buttons. Fleet then continues over Tailscale.

Use this when Fleet cannot reach SSH on the public address, or for a machine at home, which Fleet cannot reach from outside.

## Before you start

- **The Tailscale client:** it is in **Settings > Integrations**. Fleet makes the key with it. Without the client you can still join with a link, in step 3.
- **A login at the console.** At a provider it is often called VNC, noVNC, KVM or IPMI. At home, use a keyboard and a screen. When you have no password, look for a reset in the provider's panel, or reinstall the machine when it is new.
- **The machine reaches the internet.** SSH must be installed on it, even when nobody reaches it from outside.

## Steps

1. **You:** add the machine in Fleet if it is not there yet, and press **Set up** on its page. Choose **SSH does not work on this machine**.
2. **You:** log in at the console, as `root` or as a user with sudo. Remember which user this is.
3. **You:** under "1. Join your tailnet", press **Make the command** and paste it into the console. It looks like this, with a key that works once and for an hour:
   ```sh In the provider's console
   curl -fsSL https://tailscale.com/install.sh | sh && $(command -v sudo) tailscale up --hostname=atlas --auth-key=<key>
   ```
   **When the console cannot paste:** type these two instead. The second one prints a link. Open it on your own computer and approve the machine. Leave out `sudo` when you are `root`.
   ```sh In the provider's console
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up --hostname=atlas
   ```
   When `curl` is missing, install it first with `apt-get install curl`.
4. **You:** under "2. Let Fleet log in", copy the first command and run it at the console. It makes SSH listen on port 5822 too, because Fleet cannot use port 22 over Tailscale.

   **Paste it in two parts:** first everything up to the line `fi`, and the last line, which begins with `$S mkdir`, after that has finished. Many consoles lose the last line when all of it comes at once. Then look for `:5822` in this:
   ```sh In the provider's console
   ss -ltn
   ```
5. **You:** copy the second command there and run it as the user from step 2. It adds Fleet's key for that user. You can leave this out when SSH accepts a password for the user.
6. **You:** under "3. Find the machine", press **Find it on the tailnet**.

   Fleet does not find it? Open **Use an address instead**. Run `tailscale ip -4` at the console, press **Enter the Tailscale address**, enter what it shows, and then press the button that begins with **Use**.
7. **You:** the form for the connection opens, with port 5822 and Fleet's key chosen. Change **User** to the user from step 2. Under **Password for sudo**, enter its password when sudo asks for one. Press **Continue**.
8. **You:** compare the fingerprint with this, and press **Continue**:
   ```sh In the provider's console
   for F in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf $F; done
   ```
9. **You:** read what Fleet will do, and press **Set up atlas**. From here on it is the same as for any other machine. When the setup has restarted the machine and you want to log in: `ssh -p 5822 alex@atlas`.

**A shorter way is planned:** one command in place of steps 3 to 5. Fleet does not have it yet.

## The long commands without pasting

Steps 4 and 5 are too long to type. Once the machine is on your tailnet, you may not need the console any more. When SSH runs on it, log in from your own computer over Tailscale and paste them there:

```sh On your computer
ssh root@atlas
```

Use the user from step 2 in place of `root`. When the name is not known, use the address from `tailscale ip -4`.

## If something goes wrong

- **The first command cannot download anything:** the network of the machine is broken. Send your provider what these print:
  ```sh In the provider's console
  ip addr
  ping -c 3 1.1.1.1
  ```
- **The key was used or is older than an hour:** press **Make another command**.
- **Fleet does not find the machine:** its name in Tailscale must be the one in Fleet. Use the address instead.
- **No answer on port 5822:** run the last line of the command in step 4 again, and look with `ss -ltn`. Your Tailscale policy must also let the central machine reach this one.
- **You joined with a link:** the machine then belongs to you and has no tag, and its key expires after about 6 months. Turn that off in Tailscale's [list of machines](https://login.tailscale.com/admin/machines), in the menu of the machine.
- **At home:** Fleet leaves SSH open in your home network, because it is a way back in. The router blocks the internet.
