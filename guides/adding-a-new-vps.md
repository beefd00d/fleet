---
title: Adding a new VPS
version: 1.9.0
created: 2026-12-30 06:45 CST
modified: 2027-01-01 18:19 CST
tested: 2026-12-30
tested_versions: Ubuntu 24.04, Debian 13 and Ubuntu 26.04
tested_limits: The machines were virtual ones on a private network with made-up public addresses, and nothing was ordered at a provider. IPv6 was not tested. The way public SSH reopens automatically was changed after this test.
---

**Your part:** choose a name, enter the login, compare one fingerprint and press one button. Fleet does the rest in 5 to 20 minutes.

This guide is for an empty machine, including a rented dedicated server without Proxmox. If the machine already has something on it, reinstall it in the provider's panel first. That erases everything. For a machine at home, read [A machine whose SSH does not work](machine-without-ssh.md), and for Proxmox [Adding a new Proxmox node](adding-a-proxmox-node.md).

## Before you start

- **The Tailscale OAuth client:** enter it in **Settings > Integrations**. Without it, the machine does not join your tailnet and public SSH stays open.
- **The system:** Debian 13, Ubuntu 24.04 or Ubuntu 26.04, on x86-64, with at least 700 MB of RAM and 4 GB of free disk space.
- **The provider's firewall:** if there is one, it must allow TCP ports 22 and 5822. You can close both there at the end.

## If you have not ordered it yet

1. **You:** choose **Add a machine**, and **Rented, or somewhere else**. Select what it is, choose **I have not ordered it yet**, select what it is for, choose the location, press the button that begins with **Confirm**, choose a name and press **Reserve this name**.
2. **Fleet:** shows a card with the values for the order form: the hostname, the label, Fleet's SSH key and the system.
3. **You:** copy these into the order form. With Fleet's key on the machine, you do not need a password.
4. **You:** when the provider sends the address, press **I have its IP address** on the machine's page and enter it. Continue with [Connect it](#connect-it).

   Fleet may then say that the address seems to be in a different city than the one you chose. This is only a notice, and your choice stays. Lookups are often wrong, so ask your provider if you are not sure.

If you decide not to order it, press **Cancel the order**. The name is then free again.

## Add it

1. **You:** choose **Add a machine**, and **Rented, or somewhere else**. Under **What is it?** choose **VPS** or **Dedicated server**.
2. **You:** enter the public IP address. Under **What is it for?** choose its role, such as **Applications**. Press **Continue**.
3. **You:** check the location, and press the button that begins with **Confirm** and names the city.
4. **You:** accept the name or choose a different one. It is permanent. If it is one of your reserved names, tick **Yes, this is atlas**. Press **Add this machine**.

## Connect it

**You:** press **Set up** on the machine's page. Leave the SSH port at 22 unless the provider says otherwise. Then choose the matching option:

| The provider gave you | User | How does this user log in? |
|---|---|---|
| A password for `root` | `root` | **With a password** |
| A machine with Fleet's key, from the order card | `root`, or the user the provider names | **With Fleet's key. The machine already has it, or I will add it at the provider** |
| A machine with your own key | `root`, or the user the provider names | **With my own SSH key, from my computer** |
| A different user, such as `ubuntu` or `debian` | That user | Any of the three |

- **With your own key:** press **Download public key**. Run the command that Fleet shows in the folder with the file, then press **I have run it**. It looks like this:
  ```sh On your computer
  ssh-copy-id -f -i ./fleet-ed25519.pub -p 22 root@<ip>
  ```
- **With a user other than root:** the user must be allowed to use sudo. Under **Password for sudo**, enter a password only if sudo asks for one that Fleet does not have yet. With a key login, that is the user's password. With a password login, enter it only if it differs from the login password, because Fleet tries that one automatically. Leave the field empty if sudo does not ask for a password, as is usual at cloud providers.

Fleet erases every password after the test and again after the setup.

## Compare the fingerprint

1. **Fleet:** waits up to 10 minutes for the machine to respond, and shows its fingerprint. If the address or the port is wrong, press **Change the connection**. Fleet then stops waiting.
2. **You:** compare it. This matters most when you entered a password. Log in to the provider's console, or over SSH from your computer, and run this. One of the lines must have the same `SHA256:` text.
   ```sh On the new machine
   $(command -v sudo) sh -c 'for F in /etc/ssh/ssh_host_*_key.pub /var/lib/tailscale/ssh/ssh_host_*_key; do [ ! -e $F ] || ssh-keygen -lf $F; done'
   ```
3. **You:** press **Continue**. Fleet logs in once and checks the machine. That changes nothing.

## Start it

1. **You:** read what Fleet will do. Steps for services that Fleet does not support yet are marked **Skipped**. Then press **Set up atlas**.
2. **Fleet:** does the following, and shows it on the job's page. You can close the page.
   - checks the machine, and creates its DNS names
   - sets the hostname, sets the clock to UTC, and installs all updates. The machine may restart
   - creates your user with your SSH keys, and turns off `root` logins and passwords over SSH. SSH also listens on port 5822
   - joins your tailnet, and logs in over it to confirm that it works
   - turns on the firewall, and installs Docker
   - reads the hardware and the addresses
   - closes public SSH and restarts once. Public SSH reopens automatically if Fleet cannot log in
   - prepares the machine for Dokploy, if the Dokploy API keys are in Fleet
   - installs the Pulse agent, if Pulse is connected to Fleet

   If only one of the last two fails, the setup still finishes. The machine's page then says why, with a button to try it again.

## Afterwards

1. **You:** log in once yourself from a computer on your tailnet:
   ```sh On your computer
   ssh -p 5822 alex@atlas
   ```
2. **You:** set a password for the provider's console now. You need it to log in when Tailscale does not work. It does not work over SSH.
   ```sh On the new machine
   sudo passwd alex
   ```
3. **You:** if you started with a user such as `ubuntu`, turn it off: [Turn off the initial user](closing-public-ssh.md#turn-off-the-initial-user).
4. **You:** close ports 22 and 5822 in the provider's firewall, if it has one. Add the price and the renewal date on the machine's page.

## If something goes wrong

- **No response:** has the provider finished installing it? Are the address and the port correct? Does the provider's firewall allow the connection? To correct the address, press **Change the connection**, even while Fleet is still waiting, and then **Use a different address**. If Fleet finds the machine on your tailnet, it offers that address: press the button that begins with **Use**.
- **The login is refused:** Fleet tries once and stops, so that the machine does not ban it. Press **Change the connection**. Many systems allow `root` only with a key, and some providers use `ubuntu` or `debian`.
- **The machine requires a new password at the first login:** log in once yourself, choose a new password, and enter it in Fleet.
- **SSH does not work at all:** press **Connect without SSH** and read [A machine whose SSH does not work](machine-without-ssh.md).
- **A step of the setup fails:** the job's page says why. Fix the cause, then press **Run again**. The setup continues where it stopped. Early in the setup, Fleet asks for the login again, because it has erased the password.
- **"Create your user and secure SSH" fails because nothing responds:** port 5822 is closed in the provider's firewall. Open it, then press **Run again**.
- **The machine's page says that the setup could not connect it to Pulse:** the machine is set up, and only its load and traffic are missing. Fix the problem named in the warning, then press **Install the Pulse agent again** there.
- **Closing public SSH fails:** the machine reopens it automatically within 5 minutes, or within 15 if it was interrupted while closing SSH or did not come back after its restart. **Run again** waits for that.
