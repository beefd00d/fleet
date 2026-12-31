---
title: Installing Fleet
version: 1.2.0
created: 2026-12-30 06:45 CST
modified: 2026-12-30 15:23 CST
tested: 2026-12-30
tested_versions: Ubuntu 24.04
tested_limits: A key took the place of the sign-in link of Tailscale. IPv6 and a computer with macOS were not tested.
---

**Your part:** order a VPS, run one command on your workstation, answer a few questions, open one sign-in link. The installer does the rest in 5 to 20 minutes.

## Before you start

1. **You:** turn on two-factor sign-in for the account you use for Tailscale. It is the only lock on Fleet.
2. **You:** open [Tailscale's DNS page](https://login.tailscale.com/admin/dns). **MagicDNS** must be on, and so should **HTTPS Certificates**. Without the second one, Fleet's address starts with `http://`.
3. **You:** order the VPS. At least 2 GB RAM and 20 GB of free disk. Better are 2 to 4 vCPU, 4 GB RAM and 60 GB, because Dokploy and all your alerts run here too.
   - **System:** Debian 13, Ubuntu 24.04 or Ubuntu 26.04, on x86-64. ARM does not work.
   - **SSH key:** your own. Without one, know the password of `root`.
   - **Provider:** another one than most of your machines have, with a web console.
   - **Name:** choose it now and use it as the hostname. It is permanent.
4. **You:** connect your workstation to Tailscale. It needs `git`, `ssh` and an SSH key of yours. When you have none, make one with `ssh-keygen -t ed25519`.

Use an empty VPS. The installer stops when something runs there already.

## Steps

1. **You:** run this, with your GitHub name and the address of the VPS:
   ```sh On your computer
   git clone https://github.com/<owner>/fleet && cd fleet
   ./bootstrap/install.sh root@<ip>
   ```
   Add `-p` and the port when SSH is not on 22. When the provider gave you another user, such as `ubuntu`, use it in place of `root`. Keep this folder: updates and closing public SSH need it.
2. **You:** compare the fingerprint when `ssh` asks for it. Log in to the provider's web console and run this. One of the lines must have the same `SHA256:` text as the question. Then type `yes`, and enter the password when there is no key.
   ```sh In the provider's console
   $(command -v sudo) sh -c 'for F in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf $F; done'
   ```
3. **You:** answer the questions. Enter accepts what is in brackets.

   | Question | Answer |
   |---|---|
   | Use these keys? | Your public SSH keys. They will let you in later |
   | Name of the machine | The one you chose, such as `atlas` |
   | Location code | The last 3 characters of the city's UN/LOCODE, such as `nyc` |
   | Your username on the machine | The user that you will log in as, such as `alex`. Not `root` |
   | Base domain | The domain for the names of your machines, such as `example.dev` |

4. **You:** stay near the screen. After a few minutes the output stops at a line with "Open this link to add the machine to your tailnet". Open the link, and approve the machine. You have 15 minutes, and nothing goes on before that.
5. **Fleet:** sets up the system, your user, the firewall, Docker, Dokploy and Fleet. The installer then checks from your workstation that you can log in over Tailscale.
6. **You:** save the console password that it shows once, if you like. It is your way in when Tailscale does not work. Without it, set another as long as you can log in, before you need it: `sudo passwd alex` on the machine.
7. **You:** open the address after "Dokploy panel" and create the admin account **now**. Until you do, anyone whom your Tailscale policy lets in can. Its password needs at least 8 characters, with an upper case letter, a lower case letter, a number and a special character.
8. **You:** in Tailscale's [list of machines](https://login.tailscale.com/admin/machines), open the menu of the new machine and choose **Disable key expiry**. Otherwise it leaves your tailnet after about 6 months.
9. **You:** open the address after "Fleet", such as `https://atlas.example-tailnet.ts.net:8443`, on a device on your tailnet. Continue with [First-run setup](first-run-setup.md).

Public SSH is still open, for logins with a key only. Close it after it has worked on another machine: [Closing public SSH](closing-public-ssh.md#the-central-machine).

## If something goes wrong

- **The connection drops:** run the same command again. The setup continues on the VPS meanwhile, and the command shows how it goes on.
- **It says that the machine is in use:** reinstall the VPS in the provider's panel. That erases everything on it.
- **The link was not opened in time:** run the same command again. It shows a new one.
- **Fleet's address does not open:** wait 2 minutes, because the certificate is made at the first visit. Then check that this device is on your tailnet, and that you use the Tailscale account that approved the machine.
- **Fleet answers that you may not use it:** only the Tailscale login that approved the machine may. To name another one, run the same command again with `--owner-login` and that login, before `root@<ip>`. When it says that the machine has another one saved, change `fleet_owner_login` in `/etc/fleet/bootstrap.yml` on the machine, and run the command once more.
- **Anything else:** the last lines say which step failed. Running the command again is safe.
