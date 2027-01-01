---
title: Adding a new VPS
version: 1.8.0
created: 2026-12-30 06:45 CST
modified: 2027-01-01 04:42 CST
tested: 2026-12-30
tested_versions: Ubuntu 24.04, Debian 13 and Ubuntu 26.04
tested_limits: The machines were virtual ones on a private network with made-up public addresses, and nothing was ordered at a provider. IPv6 was not tested. The way in which public SSH opens again by itself was changed after this test.
---

**Your part:** choose a name, enter how to log in, compare one fingerprint, press one button. Fleet does the rest in 5 to 20 minutes.

This is for an empty machine, also for a rented dedicated server without Proxmox. To use one that has something on it, reinstall it in the provider's panel first. That erases everything. For a machine at home read [A machine whose SSH does not work](machine-without-ssh.md), and for Proxmox [Adding a new Proxmox node](adding-a-proxmox-node.md).

## Before you start

- **The Tailscale client:** it is in **Settings > Integrations**. Without it, the machine does not join your tailnet and public SSH stays open.
- **The system:** Debian 13, Ubuntu 24.04 or Ubuntu 26.04, on x86-64, with at least 700 MB RAM and 4 GB of free disk.
- **The provider's firewall:** if it has one, it must let in TCP ports 22 and 5822. You can close both there at the end.

## If you have not ordered it yet

1. **You:** choose **Add a machine**, and **Rented, or somewhere else**. Say what it is, choose **I haven't ordered it yet**, say what it is for, choose the location, press the button that begins with **Confirm**, choose a name and press **Reserve this name**.
2. **Fleet:** shows a card with what the order form asks for: the hostname, the label, Fleet's SSH key and the system.
3. **You:** copy these into the order form. With Fleet's key on the machine you need no password.
4. **You:** when the provider sends the address, press **I have its IP address** on the page of the machine and enter it. Continue with [Connect it](#connect-it).

   Fleet may then say that the address seems to be in another city than the one you chose. It only informs you, and your choice stays. Lookups are often wrong, so ask your provider when you are not sure.

If you do not order it after all, press **Cancel the order**. The name is free again.

## Add it

1. **You:** choose **Add a machine**, and **Rented, or somewhere else**. Under **What is it?** choose **VPS** or **Dedicated server**.
2. **You:** enter the public IP address. Under **What is it for?** choose its role, such as **Applications**. Press **Continue**.
3. **You:** check the location, and press the button that begins with **Confirm** and has the city in it.
4. **You:** accept the name or choose another. It is permanent. If it is one of your reserved names, tick **Yes, this is atlas**. Press **Add this machine**.

## Connect it

**You:** press **Set up** on the page of the machine. Leave the SSH port at 22 unless the provider says something else. Then choose what fits:

| The provider gave you | User | How does this user log in? |
|---|---|---|
| A password for `root` | `root` | **With a password** |
| A machine with Fleet's key, from the order card | `root`, or what the provider says | **With Fleet's key, which the machine already has or I add at the provider** |
| A machine with your own key | `root`, or what the provider says | **With my own SSH key. I can log in from my computer** |
| Another user, such as `ubuntu` or `debian` | That one | Any of the three |

- **With your own key:** press **Download public key**. Run the command that Fleet shows, in the folder with the file, and then press **I've run it**. It looks like this:
  ```sh On your computer
  ssh-copy-id -f -i ./fleet-ed25519.pub -p 22 root@<ip>
  ```
- **With another user than root:** it must be allowed to use sudo. Under **Password for sudo**, enter a password only when sudo asks for one that Fleet does not have yet: with a key, the password of the user. With a password login, only when it is not the same as the one you log in with: Fleet tries that one by itself. Leave it empty when sudo asks for nothing, as is usual at cloud providers.

Fleet erases every password after the test and again after the setup.

## Compare the fingerprint

1. **Fleet:** waits up to 10 minutes for the machine to answer, and shows its fingerprint. When you see that the address or the port is wrong, press **Change the connection**. Fleet then stops waiting.
2. **You:** compare it, above all when you entered a password. Log in to the provider's console, or over SSH from your computer, and run this. One of the lines must have the same `SHA256:` text.
   ```sh On the new machine
   $(command -v sudo) sh -c 'for F in /etc/ssh/ssh_host_*_key.pub /var/lib/tailscale/ssh/ssh_host_*_key; do [ ! -e $F ] || ssh-keygen -lf $F; done'
   ```
3. **You:** press **Continue**. Fleet logs in once and looks at the machine. That changes nothing.

## Start it

1. **You:** read what Fleet will do. Steps for services that Fleet does not have yet are marked **Skipped**. Then press **Set up atlas**.
2. **Fleet:** does this, and shows it on the page of the job. You can close the page.
   - checks the machine, and creates its names in DNS
   - sets the hostname and the clock, to UTC, and updates everything. It may restart
   - creates your user with your SSH keys, and refuses `root` and passwords over SSH. SSH also listens on port 5822
   - joins your tailnet, and logs in over it to prove that it works
   - turns on the firewall, and installs Docker
   - reads the hardware and the addresses
   - closes public SSH and restarts once. It opens again by itself when Fleet cannot log in
   - makes the machine a server of Dokploy, when the keys of Dokploy are in Fleet
   - installs the agent of Pulse, when Pulse is connected to Fleet

   When only one of the last two fails, the setup is done all the same. The page of the machine then says why, with a button to try it again.

## Afterwards

1. **You:** log in once yourself, on a computer on your tailnet:
   ```sh On your computer
   ssh -p 5822 alex@atlas
   ```
2. **You:** set a password for the provider's console now. It is your way in when Tailscale does not work, and does not work over SSH.
   ```sh On the new machine
   sudo passwd alex
   ```
3. **You:** when you started with a user such as `ubuntu`, turn it off: [Turn off the first login](closing-public-ssh.md#turn-off-the-first-login).
4. **You:** close ports 22 and 5822 in the provider's firewall, if it has one. Add the price and the renewal date on the page of the machine.

## If something goes wrong

- **No answer:** has the provider finished installing it? Are the address and the port right? Does the provider's firewall let it in? To correct the address, press **Change the connection**, also while Fleet still waits, and then **Use another address**. When Fleet finds the machine on your tailnet, it offers that address: press the button that begins with **Use**.
- **The login is refused:** Fleet tries once and stops, so that the machine does not ban it. Press **Change the connection**. Many systems let `root` in only with a key, and some providers use `ubuntu` or `debian`.
- **The machine wants a new password at the first login:** log in once yourself, choose a new one, and enter that in Fleet.
- **SSH does not work at all:** press **Connect without SSH** and read [A machine whose SSH does not work](machine-without-ssh.md).
- **A step of the setup fails:** the page of the job says why. Fix that, then press **Run again**. It goes on where it stopped. Early in the setup Fleet asks for the login once more, because it has erased the password.
- **"Create your user and secure SSH" fails because nothing answers:** port 5822 is closed in the provider's firewall. Open it, then press **Run again**.
- **The page of the machine says that the setup could not connect it to Pulse:** the machine is set up, and only its load and traffic are missing. Repair what the warning says, then press **Install the Pulse agent again** there.
- **Closing public SSH fails:** the machine opens it again by itself within 5 minutes, or within 15 when it was cut off while it closed SSH or did not come back after its restart. **Run again** waits for that.
