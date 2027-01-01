---
title: Closing public SSH and turning off the first login
version: 1.10.0
created: 2026-12-30 06:45 CST
modified: 2026-12-31 19:05 CST
tested:
tested_versions:
---

**Your part:** make sure that you have a way back in, and press one button. For the central machine, run one command on your workstation.

Afterwards SSH answers only over Tailscale. The machine undoes the change by itself when nobody proves that they can still log in.

## Before you start

1. **You:** log in over Tailscale yourself, once:
   ```sh On your computer
   ssh -p 5822 alex@atlas
   ```
2. **You:** set a password for the provider's console if you do not have one. It is your way in when Tailscale does not work. It does not work over SSH.
   ```sh On the machine
   sudo passwd alex
   ```
3. **You:** open the provider's console once, to know where it is. Keep a copy of [Locked out](locked-out.md) outside Fleet.

## A machine that Fleet set up

The setup of a new machine does this at its end. You need it only when public SSH is still open, as it stays on a machine at home. There, SSH in your home network is a way back in. It stays open after closing, on port 5822 and only over IPv4.

**When it was skipped because there was no Tailscale:** the button is not there. Enter the client in **Settings > Integrations**, then open the last setup on the tab **Jobs** of the machine and press **Run again**. That closes public SSH too.

1. **You:** press **Close public SSH** on the page of the machine, and read what happens. For a machine at home it shows your home network. If that is not the right one, go back and press **Make primary** at the address in the right one.
2. **You:** tick **Restart the machine once** when nothing important runs there. Only a restart shows that Tailscale comes back by itself. Services stop for about a minute.
3. **You:** press **Close public SSH**.
4. **Fleet:** logs in twice over Tailscale, starts a timer on the machine that undoes everything, closes ports 22 and 5822 to everything but Tailscale and your home network, and logs in once more. Only then does it stop the timer.

To look again later, press **Check it now** on the same page, and then **Close public SSH**. When the page says that SSH is open or that Fleet does not know, there is only the second button. That closes SSH when it is open. Otherwise it changes nothing, except at home when your home network is another one now: then SSH stays open from the new one.

## The central machine

Fleet cannot do this for its own machine. Your workstation does it.

**If it is at home, you:** first set `fleet_hosting: home` and `fleet_home_network`, such as `192.0.2.0/24`, in `/etc/fleet/bootstrap.yml` on it. Without them, SSH from your home network is closed too.

1. **You:** close another machine from Fleet first. That shows that it works with your Tailscale policy.
2. **You:** wait until no job runs. The restart would cut it off.
3. **You:** on the workstation that installed Fleet, connected to Tailscale, run this in the same folder:
   ```sh On your computer
   ./bootstrap/install.sh --lockdown atlas
   ```
   If you installed it with `--ssh-identity` or `--ssh-option`, give the same options again. It asks nothing, takes a few minutes and restarts the machine once. Fleet is away meanwhile.
4. **Fleet:** shows the result on the page of the central machine a few minutes later.

## How you get in afterwards

| Way in | Command |
|---|---|
| Your key, over Tailscale | `ssh -p 5822 alex@atlas` |
| Tailscale SSH, when your Tailscale policy allows it | `ssh alex@atlas` |
| At home, without Tailscale: your key, with the address of the machine there | `ssh -p 5822 alex@192.0.2.10` |
| Without Tailscale | The provider's console, then `sudo fleet-restore-ssh` |

## If it fails

- **Fleet cannot log in over Tailscale:** nothing was changed. Your Tailscale policy must let the central machine reach port 5822 of this one.
- **It failed after the change:** the machine opens SSH again by itself. When everything was closed and only the login failed, that is within 5 minutes. When it was cut off while it closed SSH, because the job, the installer or the connection stopped, or when the machine did not come back after its restart, it is within 15 minutes. Then press **Run again** on the page of the job. For the central machine, run the same command again.
- **The Tailscale key expires soon:** in Tailscale's [list of machines](https://login.tailscale.com/admin/machines), turn off the key expiry in the menu of the machine.
- **Another rule of the firewall lets the internet in:** Fleet does not remove rules that are not its own. The message names it. Remove it, and try again.
- **A rule or an SSH server only shows after the next restart:** Fleet also reads what the machine would load then. The message says so, and names the file or the unit. Remove the rule, or turn that server off, and try again.
- **SSH listens on another port:** Fleet turns off the ports that are set in the files of the SSH server. The message names one that comes from somewhere else, such as a second SSH server. Turn that off, and try again.
- **The page says that nobody looked at IPv6 from outside:** SSH is closed as far as the machine itself can tell. Fleet's own machine has no way to IPv6. Choose a rented machine with IPv6 under **The machine that looks from outside** in **Settings > Checks**. Fleet then tries the IPv6 addresses of all others from there every hour, and the tab **Checks** says when SSH answers. The chosen machine cannot try itself. To be sure at once, try `ssh -6 -p 5822 alex@<IPv6 address>` from a computer that has IPv6 and is not in your tailnet. It must not answer.
- **The page says that Fleet's connections get no answer, and that there is no earlier one:** Fleet cannot tell a closed port from a network that does not work. That can be the network of Fleet's machine, or SSH was closed there before Fleet first looked. The page says so until SSH was open once and is closed again. You do not have to do that. To be sure, try `ssh -p 5822 alex@<address>` from a computer that is not in your tailnet. It must not answer.

## What "closed" means

The page says when Fleet last checked the machine. Somebody with root on it can open SSH again afterwards. Every hour Fleet logs in, reads whether the firewall lets SSH in over IPv4 or IPv6, and tries SSH from outside. Over IPv4 it does that itself. Over IPv6 it needs the machine that you choose in **Settings > Checks**. Fleet's own machine is tried only from there, over IPv4 too, and its settings are read on the machine itself. When something is open, the tab **Checks** says so and you get a message. After a change to the firewall or to SSH on the machine, press **Check it now**.

## Turn off the first login

When a setup started with a user such as `ubuntu`, that user can still log in with its key and use sudo. Fleet does not turn it off without being asked.

1. **You:** log in as your own user once.
2. **You:** press **Turn off ubuntu** on the page of the machine, and confirm. For the central machine, run this on it:
   ```sh On the machine
   sudo usermod --lock --expiredate 1 --shell /usr/sbin/nologin ubuntu
   ```
   ```sh On the machine
   sudo loginctl disable-linger ubuntu; sudo loginctl terminate-user ubuntu
   ```
3. **Fleet:** with the button, proves its own login before and after. When that fails, the machine turns the user on again within 5 minutes. The commands alone do not do that. Then it ends the programs and sessions of the user, as the second command does.

The files of the user stay. To turn it on again:

```sh On the machine
sudo usermod --unlock --expiredate '' --shell /bin/bash ubuntu
```

If the user had services of its own that ran without a login, which the job says when it was so, also run:

```sh On the machine
sudo loginctl enable-linger ubuntu
```

For a user with only a key, this prints "unlocking the user's password would result in a passwordless account". The command works all the same, and the user can log in with its key again.

There is no button for `root`, which SSH refuses already, and none on a Proxmox node, which needs its `root`.
