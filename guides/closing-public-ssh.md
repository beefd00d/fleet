---
title: Closing public SSH and turning off the initial user
version: 1.12.0
created: 2026-12-30 06:45 CST
modified: 2027-01-02 01:12 CST
tested:
tested_versions:
---

**Your part:** make sure that you can get back in, and press one button. For the Fleet host, the machine that Fleet runs on, run one command on your workstation.

Afterwards, SSH responds only over Tailscale. The machine undoes the change automatically unless a login confirms that access still works.

## Before you start

1. **You:** log in over Tailscale yourself, once:
   ```sh On your computer
   ssh -p 5822 alex@atlas
   ```
2. **You:** set a password for the provider's console if you do not have one. You need it to log in when Tailscale does not work. It does not work over SSH.
   ```sh On the machine
   sudo passwd alex
   ```
3. **You:** open the provider's console once, so that you know where it is. Keep a copy of [Locked out](locked-out.md) outside Fleet.

## A machine that Fleet set up

The setup of a new machine does this at the end. You need this only if public SSH is still open, as it is on a machine at home. There, SSH from your home network is another way to log in. It stays open after you close public SSH, on port 5822 and only over IPv4.

**If it was skipped because Tailscale was not set up:** the button is not there. Enter the OAuth client in **Settings > Integrations**, then open the last setup on the **Jobs** tab of the machine and press **Run again**. That closes public SSH too.

1. **You:** press **Close public SSH** on the machine's page, and read what happens. For a machine at home, it shows your home network. If it is the wrong one, go back and press **Make primary** next to the address in the correct network.
2. **You:** tick **Restart the machine once** if nothing important is running there. Only a restart shows that Tailscale comes back automatically. Services stop for about a minute.
3. **You:** press **Close public SSH**.
4. **Fleet:** logs in twice over Tailscale, starts a timer on the machine that undoes everything, closes ports 22 and 5822 to everything except Tailscale and your home network, and logs in again. Only then does it stop the timer.

To check again later, press **Check it now** on the same page, and then **Close public SSH**. If the page says that SSH is open or that its state is unknown, only the second button is there. It closes SSH if it is open. Otherwise it changes nothing, except at home if your home network has changed: then SSH stays open from the new one.

## The Fleet host

Fleet cannot do this for the machine it runs on. Your workstation does it.

**If it is at home, you:** first set `fleet_hosting: home` and `fleet_home_network`, such as `192.0.2.0/24`, in `/etc/fleet/bootstrap.yml` on it. Without them, SSH from your home network is closed too.

1. **You:** close public SSH on another machine from Fleet first. That shows that it works with your Tailscale policy.
2. **You:** wait until no job is running. The restart would interrupt it.
3. **You:** on the workstation that installed Fleet, connected to Tailscale, run this in the same folder:
   ```sh On your computer
   ./bootstrap/install.sh --lockdown atlas
   ```
   If you installed it with `--ssh-identity` or `--ssh-option`, give the same options again. It asks no questions, takes a few minutes and restarts the machine once. Fleet is unavailable during that time.
4. **Fleet:** shows the result on the page of the Fleet host a few minutes later.

## How to log in afterwards

| Login | Command |
|---|---|
| Your key, over Tailscale | `ssh -p 5822 alex@atlas` |
| Tailscale SSH, if your Tailscale policy allows it | `ssh alex@atlas` |
| At home, without Tailscale: your key, with the machine's address at home | `ssh -p 5822 alex@192.0.2.10` |
| Without Tailscale | The provider's console, then `sudo fleet-restore-ssh` |

## If it fails

- **Fleet cannot log in over Tailscale:** nothing was changed. Your Tailscale policy must allow the Fleet host to reach port 5822 of this machine.
- **It failed after the change:** the machine reopens SSH automatically. If everything was closed and only the login failed, this happens within 5 minutes. If closing SSH was interrupted because the job, the installer or the connection stopped, or if the machine did not come back after its restart, it happens within 15 minutes. Then press **Run again** on the job's page. For the Fleet host, run the same command again.
- **The Tailscale key expires soon:** in Tailscale's [list of machines](https://login.tailscale.com/admin/machines), turn off key expiry in the machine's menu.
- **Another firewall rule lets the internet in:** Fleet does not remove rules that are not its own. The message names the rule. Remove it, and try again.
- **A rule or an SSH server takes effect only after the next restart:** Fleet also reads what the machine would load then. The message says so, and names the file or the unit. Remove the rule, or turn that server off, and try again.
- **SSH listens on another port:** Fleet turns off the ports that are set in the SSH server's configuration files. The message names a port that comes from somewhere else, such as a second SSH server. Turn that off, and try again.
- **The page says that it has not been checked from outside over IPv6:** SSH is closed as far as the machine itself can tell. The Fleet host has no IPv6 connection. Choose a rented machine with IPv6 under **Machine that checks from outside** in **Settings > Checks**. Fleet then tries the IPv6 addresses of all other machines from there every hour, and the **Checks** tab says if SSH responds. The chosen machine cannot check itself. To be sure now, try `ssh -6 -p 5822 alex@<IPv6 address>` from a computer that has IPv6 and is not in your tailnet. It must not respond.
- **The page says that a check from outside got no response, and that there is no earlier response:** the address was checked, and SSH did not respond there. Fleet has never seen SSH respond at that address, so it cannot tell a closed port from a network that does not work. To be sure, try the command above from a computer with IPv6.
- **The page says that Fleet's connections get no response, and that there is no earlier response:** Fleet cannot tell a closed port from a network that does not work. The cause can be the network of the Fleet host, or SSH was closed there before Fleet first checked. The page keeps saying this until SSH has been open once and is closed again. You do not have to do that. To be sure, try `ssh -p 5822 alex@<address>` from a computer that is not in your tailnet. It must not respond.

## What "closed" means

The page says when Fleet last checked the machine. Anyone with root on it can open SSH again afterwards. Every hour, Fleet logs in, reads whether the firewall lets SSH in over IPv4 or IPv6, and tries SSH from outside. Over IPv4 it does that itself. Over IPv6 it needs the machine that you choose in **Settings > Checks**. The Fleet host is tried only from there, over IPv4 too, and its settings are read on the machine itself. If something is open, the **Checks** tab says so and you get a message. After a change to the firewall or to SSH on the machine, press **Check it now**.

## Turn off the initial user

The initial user is the one a setup started with, such as `ubuntu`. That user can still log in with its key and use sudo. Fleet does not turn it off unless you ask.

1. **You:** log in as your own user once.
2. **You:** press **Turn off ubuntu** on the machine's page, and confirm. For the Fleet host, run this on it:
   ```sh On the machine
   sudo usermod --lock --expiredate 1 --shell /usr/sbin/nologin ubuntu
   ```
   ```sh On the machine
   sudo loginctl disable-linger ubuntu; sudo loginctl terminate-user ubuntu
   ```
3. **Fleet:** with the button, tests its own login before and after. If that fails, the machine turns the user on again within 5 minutes. The commands alone do not do that. Then Fleet ends the user's programs and sessions, as the second command does.

The user's files stay. To turn the user on again:

```sh On the machine
sudo usermod --unlock --expiredate '' --shell /bin/bash ubuntu
```

If the user had services of its own that ran without a login, also run this. The job says whether it did:

```sh On the machine
sudo loginctl enable-linger ubuntu
```

For a user with only a key, this prints "unlocking the user's password would result in a passwordless account". The command still works, and the user can log in with its key again.

There is no button for `root`, which SSH already refuses, and none on a Proxmox node, which needs its `root`.
