# Fleet: Setup Guides

| | |
|---|---|
| Version | 3.11.0 |
| Created | 2026-12-28 13:03 CST |
| Last modified | 2027-01-01 16:47 CST |

This file is the starting content for the guides shown inside Fleet. Section 6 of `FLEET_SPEC.md` describes how Fleet displays them.

**For the builder**

- Split this file into one Markdown file per guide and per shared block, in `guides/`.
- Replace `{{placeholders}}` with real values for the machine being set up.
- `[include: name]` inserts a shared block in full, so the reader never has to jump to another page. `[include: G4]` inserts that guide's steps the same way.
- **You** marks something the owner does. **Fleet** marks something Fleet does by itself. **Check** marks something Fleet tests before the next step unlocks.
- **Keep the owner's part as small as possible.** If Fleet can do or check something safely, it must not ask the owner to do it. Start each guide with "Your part".
- Commands have not been run on the owner's machines. Test every guide on a real or virtual machine, then record the date and versions tested in its front matter. Show "Not tested yet" until then.

## Which guide do I need?

Fleet asks two questions, then works out the rest after it connects.

1. **Where is it?** Rented, at home, or inside a Proxmox node
2. **Is there anything on it to keep?** Yes, no, or not sure ("not sure" counts as yes)

It then asks what it is, showing only what fits. Every combination below is supported:

| What it is | Rented, new | Rented, in use | Home, new | Home, in use |
|---|---|---|---|---|
| VPS | G3 | G4 | - | - |
| Dedicated or bare metal | G5 | G6 | G7 | G8 |
| Proxmox node | G9 | G10 | G9 | G10 |
| TrueNAS | G13 | G13 | G13 | G13 |
| Router or network device | G20 | G20 | G20 | G20 |
| SFTP storage | G25 | G25 | G25 | G25 |
| macOS, anything else | G15 | G15 | G15 | G15 |

Inside a Proxmox node, wherever it is: VM (G11) or LXC container (G12).

Other guides: installing Fleet (G1), getting started (G2), using the bootstrap without Fleet (G22), updating Fleet (G23), moving a service (G24), SFTP storage (G25), choosing what to buy (G26), log servers (G14), reinstalling (G16), changing role or location (G17), retiring (G18), locked out (G19), connecting Claude (G21).

---

# Shared blocks

## block: connect

How Fleet gets in the first time. Choose one.

**A. Username and password**

1. **You:** enter the address, port (default 22), username and password. If the user is not root and needs a different password for sudo, enter that too.
2. **Fleet:** logs in, installs its own key, then deletes the password. If the server demands a new password at first login, Fleet sets a strong one and shows it to you once.

**B. Fleet's SSH key**

1. **You:** choose **Download public key** or **Copy**, and add it to the server or the provider's SSH key page.
2. **You:** enter the address, port and username.

**C. You can already log in with SSH from your computer**

Best for machines already in use. Fleet never sees your password or private key.

1. **You:** enter the address, port and username in Fleet, so it can fill in the commands below.
2. **You:** choose **Download public key**, then run this on your own computer, in the folder you saved it to:
   ```
   ssh-copy-id -f -i ./fleet.pub -p {{port}} {{user}}@{{host}}
   ```
   `-f` is needed because you have only Fleet's public key, not its private one. Run it once, because it adds the key again each time.

   If you normally connect with a shortcut from your SSH config, such as `ssh myserver`, use that name in place of `-p {{port}} {{user}}@{{host}}`.
3. **You:** choose **I have run it**. **Check:** Fleet tries its key once, then continues. It does not keep trying by itself, because `fail2ban` could block it.

The user needs sudo. If sudo asks for a password, Fleet asks you for it once and does not keep it.

**D. You haven't ordered it yet**

Start here for anything new. Many providers ask for a hostname or SSH key on the order form, and the hostname can be hard to change later.

1. **You:** choose **Add machine > I haven't ordered it yet**. Pick the role, location and provider, then accept the suggested name or choose another. Fleet reserves it.
2. **Fleet:** shows an order card with everything the form may ask for, each with a copy button:
   - **Hostname:** `{{name}}.{{base_domain}}`, or `{{name}}` if the form does not accept dots
   - **Label or nickname:** `{{name}}`
   - **SSH key:** Fleet's public key. If the provider rejects it, switch the format to RSA. Fleet remembers which providers already have it
   - **System:** current Ubuntu LTS or Debian
3. **You:** paste those into the order form. Use the name, never the identifier, because the identifier can change.
4. **Fleet:** keeps the machine as "Waiting for IP".
5. **You:** when the IP arrives, open the machine and enter the IP, port, username, and the password if you did not use the key.

If you cancel the order, choose **Cancel this machine**. The name becomes available again, because it was never used.

**Then, for all four**

- **Check:** Fleet tests the login and shows the server's fingerprint. Choose **Continue**. For extra certainty, compare it with the output of this command in the provider's console:
  ```
  ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
  ```
  This matters most with a password, because a password sent to the wrong server is exposed.
- **Fleet:** removes its setup key from the server once Tailscale works.

**If it does not connect**

If the server does not answer, Fleet waits up to 10 minutes for it to start. If the login is refused, Fleet stops and says why, so it does not get blocked. Check that the server has finished installing, that the port is right, and that the provider's firewall allows it. Some providers use a username other than `root`, such as `ubuntu` or `debian`.

If it still fails: [include: console-fallback]

## block: home-connect

Fleet runs outside your home, so it needs one always-on machine there to reach the others. That is the **home gateway**.

**The first home machine**

1. **You:** run the one command Fleet shows, on the machine itself:
   ```
   curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up --ssh --hostname={{name}} --auth-key={{auth_key}}
   ```
   The key works once and expires in an hour.
2. **Check:** Fleet sees it and does everything else over Tailscale.
3. **You:** if it is always on, choose **Use as home gateway**.

**Every home machine after that**

1. **You:** enter its home network address, such as `192.168.1.20`, and connect with a password or Fleet's key. Nothing needs to be run on the machine.
2. **Fleet:** connects through the gateway, installs Tailscale on it, then uses Tailscale directly.

If the machine is already on your tailnet, pick it from the list and skip all of this.

## block: console-fallback

Only when Fleet cannot connect over SSH.

1. **You:** open the provider's console (often called VNC, noVNC, KVM or IPMI). At home, use a keyboard and screen. Log in with the provider's username and password. If you have no password, look for a reset option in the provider's panel, or reinstall the server if it is new.
2. **You:** run the command Fleet shows:
   ```
   curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up --ssh --hostname={{name}} --auth-key={{auth_key}}
   ```
   If the console cannot paste, install Tailscale first, run `sudo tailscale up --ssh`, and open the short sign-in link it prints on your own computer. Fleet then adds the right tag.
3. **Fleet:** connects over Tailscale and continues with the setup.

If the command cannot reach the internet, the server has a network problem. Send the provider the output of `ip addr` and `ping -c 3 1.1.1.1`.

## block: standard-setup

**Fleet:** does all of this and shows it live. You can close the page.

1. Detects the system, hardware, provider and location
2. Hostname, timezone, a full update, your standard packages and automatic security updates
3. Your user, SSH keys and passwordless sudo, with the normal SSH server on port 5822 and `fail2ban`
4. DNS records
5. Tailscale, then a fresh login over it
6. UFW firewall, including rules for Docker
7. Docker
8. Pulse agent, created and linked through Pulse's API
9. Log shipping
10. Dokploy registration and setup
11. SSH lockdown, after Fleet proves it can log in over Tailscale. New machines are restarted once to make sure Tailscale comes back. It undoes itself if anything fails
12. All the checks in the scheduled check, saved as this machine's expected state

If a step fails, Fleet shows likely causes. Choose **Retry** and it continues from there. Steps for services you have not set up are skipped and run later.

## block: final-checks

**Check:** Fleet tests Tailscale login, that public SSH is closed from outside, UFW, live stats in Pulse, a test log line on each log server, and the Dokploy connection.

**You:** add the price, renewal date and traffic allowance now or later. If the provider has its own firewall, close ports 22 and 5822 there too.

## block: take-stock

**Fleet:** looks without changing anything, and lists every open port and what uses it, containers, services, scheduled jobs, disk space, and existing firewall rules. It marks each port with a suggestion.

**You:** review the list, and confirm that a recent backup exists.

---

# G1. Installing Fleet

**Your part:** order a VPS, run one command on your workstation, answer a few questions, open one sign-in link.

Suggested size: 2 to 4 vCPU, 4 GB RAM or more, 60 to 80 GB disk, with a current Ubuntu LTS or Debian release. Use a different provider from most of your other machines.

1. **You:** turn on two-factor sign-in for the account you use for Tailscale. It is the only lock on Fleet.
2. **You:** order the VPS with your own SSH key. Choose its name first and use it as the hostname.
3. **You:** on your workstation, which should be on Tailscale, run:
   ```
   git clone https://github.com/{{github_owner}}/fleet.git && cd fleet
   ./bootstrap/install.sh root@{{ip}}
   ```
   Add `-p` and the port if SSH is not on 22. If the VPS has no SSH key yet, enter its password when asked.
4. **You:** answer the questions. Most answers are already suggested.
5. **You:** open the Tailscale link it prints and approve the machine.
6. **Installer:** sets up the machine, firewall, Docker, Dokploy and Fleet, checks from your workstation that nothing private is public, then prints Fleet's address. If your connection drops, run the same command again.
7. **You:** open the address on a device that is on Tailscale, and continue with G2.

# G2. Getting started

**Your part:** connect your accounts. The panel **Getting started** on the dashboard lists what is not set up yet, and each line leads to the page where you enter it. Fleet tests each one as you enter it. You can skip any line.

1. **Fleet host.** **You:** check the details and choose **Register**. If you already have named machines, type their names in **Settings > General**, so Fleet does not reuse them.
2. **Tailscale access.** **You:** in Tailscale's **Access controls**, add these to `tagOwners`:
   ```
   "tag:fleet":  ["autogroup:admin"],
   "tag:server": ["autogroup:admin", "tag:fleet"]
   ```
   Then create an OAuth client tagged `tag:fleet`, with permission to read devices, create auth keys and edit the policy file. Paste its ID and secret. **Fleet:** shows the exact rules it needs. **You:** choose **Apply**, or paste them yourself if you prefer not to give it that permission.
3. **Porkbun.** **You:** create an API key limited to DNS and to the domains you want to manage in Fleet, including `{{base_domain}}`, and paste it. Turn on API access for each domain in Porkbun if Fleet says it is off.
4. **Dokploy.** **You:** open the Dokploy link Fleet shows straight away, create the admin account, turn on two-factor sign-in, create an API key and paste it. **Fleet:** makes limited keys for daily use where Dokploy allows it.
5. **Pulse.** **Fleet:** deploys it through Dokploy, completes its first setup and connects to it. **You:** save the password it shows once.
6. **Finish this machine.** **You:** run the one command Fleet shows. It adds the right Tailscale tag, gives Fleet, Pulse and Dokploy their own addresses, and installs the Pulse agent. **Check:** Fleet opens each new address. Bookmark `https://fleet.<your-tailnet>.ts.net`, which stays the same if you ever replace this machine. Fleet does not change its own machine by itself.
7. **Heartbeat.** **You:** create a free check at healthchecks.io that expects a signal every minute, and paste its address. **Fleet:** sends a test signal.
8. **Alerts and backups.** **You:** choose where alerts go and where backups are kept. **Fleet:** sends a test alert, makes a backup and checks that it can be restored.
9. **Lockdown.** After it has worked on another machine, **You:** run this on your workstation:
   ```
   ./bootstrap/install.sh --lockdown {{name}}
   ```
   It closes public SSH, proves you can still log in over Tailscale, and undoes itself if you cannot.

# G3. New VPS

**Your part:** connection details, then one screen to confirm.

For an idle VPS you want to wipe, reinstall it in the provider's panel first. That erases everything.

1. [include: connect]
2. **Fleet:** detects the system, hardware, provider and location, and suggests a name and identifier.
3. **You:** choose the role, check the location, and choose **Start**.
4. [include: standard-setup]
5. [include: final-checks]

# G4. VPS already in use

**Your part:** connection details, choose how far to go, review what Fleet found.

| Level | What Fleet does | Risk |
|---|---|---|
| 1. Record | Adds it to the inventory only | None |
| 2. Monitor | Adds Tailscale, the Pulse agent, log shipping and the scheduled check | Low |
| 3. Manage | Adds users, updates, UFW, lockdown and Dokploy | Can interrupt running services |

You can stop at any level and continue later. If the system is out of support, such as Ubuntu 20.04, it is usually safer to set up a new VPS (G3), move the services, and retire the old one (G18).

**Level 1.** **You:** enter the IP, name and identifier. Done.

**Level 2**

1. **You:** take a snapshot at the provider, if offered.
2. [include: connect]
3. [include: take-stock]
4. **Fleet:** installs monitoring. It does not touch the hostname, firewall, SSH settings, Docker or updates. Container logs are collected only if Docker already writes to the system journal.
5. **Check:** the ports that were open before still respond.

**Level 3.** Each step is separate and none is preselected. Before each one, Fleet says what could be interrupted.

6. **Users:** adds your account beside existing ones and removes nothing.
7. **Updates:** may need a restart. Pick a time.
8. **Docker logging:** restarts Docker, and containers must be recreated for it to take effect.
9. **UFW:** **Fleet** builds rules from the ports it found. **You** mark each as public, tailnet only or closed. Existing rules are saved first and shown side by side. It undoes itself if Fleet loses contact.
10. **SSH lockdown:** Fleet proves it can log in over Tailscale, then closes public SSH. It undoes itself if anything fails. The restart test is optional here, because it interrupts your services.
11. **Dokploy:** needs ports 80 and 443. If something else uses them, Fleet names it and stops. Move those sites during planned downtime, or leave Dokploy off. Existing containers keep running as "Not managed by Dokploy". Dokploy also turns on Docker Swarm mode.
12. [include: final-checks]

# G5. New rented dedicated server

**Your part:** order it with RAID, secure remote management, then as G3.

1. **You:** order it with a current Debian or Ubuntu LTS release, and RAID 1 if it has two matching disks. RAID covers a failed disk. It is not a backup.
2. **You:** change the default password on the remote management port (IPMI, iDRAC, iLO), and limit it to the provider's VPN or your IP. Fleet cannot do this one, because it is separate from the server.
3. [include: connect]
4. **Fleet:** compares the hardware with what the provider's product name says, checks RAID, and checks each disk's health and wear. Rented servers often have used disks.
5. **You:** if Fleet flags a disk, ask the provider to replace it before you put data on it. Fleet writes the message with the disk's serial number and readings.
6. **You:** choose the role, check the location, and choose **Start**.
7. [include: standard-setup]
8. [include: final-checks]

# G6. Rented dedicated server already in use

As G4, with two additions:

- **Fleet:** checks RAID and disk health first. Fix a failing disk before anything else.
- **You:** secure the remote management port as in G5. Do not restart the server until you have a backup and working remote management. One that has run for years may not come back cleanly.

[include: G4]

# G7. New or wiped machine at home

**Your part:** install the system from a USB stick, then connect it.

1. **You:** download Debian stable or Ubuntu Server LTS and write it to a USB stick. **Fleet** offers an answer file that fills in your user, SSH key and Fleet's key during installation. Installing erases the chosen disk, so unplug any disk you want to keep.
2. **You:** set the BIOS to turn on after a power cut, if it should always be on.
3. [include: home-connect]
4. **You:** choose the role and whether it is always on. The location is remembered from last time.
5. [include: standard-setup]
6. **Fleet:** sets UFW to allow your home network and the tailnet. Public DNS and SSH lockdown are off unless you turn them on.
7. [include: final-checks]

Do not forward ports from your router to it. To publish a service from home, **Fleet** can set up the route through one of your `prx` machines, once you confirm it.

# G8. Home machine already in use

1. [include: home-connect]
2. **You:** choose level 2 or 3, as described in G4.
3. [include: take-stock]
4. **Fleet:** continues as in G4, with the home settings from G7.
5. [include: final-checks]

# G9. New Proxmox node

For a rented or home node.

**Your part:** install Proxmox, then connect it.

1. **You:** rented: choose the provider's Proxmox template, or install through remote management and follow step 2 of G5. Home: install from a USB stick. Use ZFS RAID 1 if there are two matching disks. Installing erases them.
2. **You:** connect as `root`, using the password you set during installation:
   - Rented: [include: connect]
   - Home: [include: home-connect]
3. **Fleet:** installs Tailscale, switches to the no-subscription package source if you have no subscription, updates, adds your users, ships logs, and checks the disks.
4. **Fleet:** creates a read-only Proxmox account for Pulse and connects the two.
5. **You:** turn on two-factor sign-in for the Proxmox account.
6. **Fleet:** rented only, and only after both work over Tailscale: closes ports 8006 and 22 to the internet using Proxmox's own firewall, with the same automatic undo. Traffic between cluster nodes stays open. Fleet does not use UFW here, because it conflicts with Proxmox's firewall.
7. **You:** choose where backups go. **Fleet:** checks that a scheduled backup exists and warns if it does not.

Run services inside VMs, not on the node.

# G10. Proxmox node already in use

For a rented or home node.

1. **You:** connect it as in step 2 of G9.
2. **Fleet:** checks the VMs, containers and backups without changing anything, and lists VMs with no recent backup.
3. **Fleet:** adds Tailscale, log shipping and the read-only Pulse connection. For a cluster, one connection covers all nodes.
4. **Fleet:** lists every VM and container. **You:** tick the ones to track. Names and locations are filled in.
5. **You:** for each running VM or container you want fully set up, choose **Set up**. Fleet continues with G11 or G12.
6. **You:** updates and firewall changes are separate and off by default, as in G9.

# G11. VM inside Proxmox

**Your part:** create the VM, then choose **Set up**.

1. **You:** create the VM with a current Debian or Ubuntu LTS release. If you use a cloud image, paste Fleet's public key into its Cloud-Init settings, and no password is needed.
2. **You:** in **Discovered**, choose **Set up** beside it, and enter a username and password if you did not use Fleet's key.
3. **Fleet:** connects through the Proxmox node, installs the guest agent, and turns on that option in Proxmox. It asks before the restart this needs.
4. **Fleet:** checks whether the VM was cloned and shares an identity with another. If so, it asks, then gives it a new one.
5. [include: standard-setup]
6. [include: final-checks]

# G12. LXC container inside Proxmox

Use a VM (G11) for Docker or Dokploy.

1. **You:** create an unprivileged container from a Debian or Ubuntu template.
2. **You:** in **Discovered**, choose **Set up** beside it. No login is needed.
3. **Fleet:** through the node, gives the container access to `/dev/net/tun`, asks before restarting it, then installs Tailscale, your users and log shipping. Stats come from Proxmox.
4. **Check:** it appears on the tailnet and Fleet can log in.

# G13. TrueNAS

For TrueNAS 25.10, at home or elsewhere. After setup, Fleet only reads from it.

**Your part:** one temporary key, then approve the changes.

1. **You:** in TrueNAS, open **My API Keys** from the user icon at the top right, create a key named `fleet-setup`, and paste it into Fleet with the TrueNAS address. At home, Fleet needs a home gateway to reach it. Without one, use the manual steps below.
2. **Fleet:** shows the four changes it will make through TrueNAS's own API. **You:** approve them:
   - Install the Tailscale app, with **Userspace** off and **Host Network** on
   - Create a `pulse` user with the **Read-Only Administrator** privilege
   - Create an API key for that user and give it to Pulse
   - Send logs to both log servers, once they exist
3. **Fleet:** deletes the `fleet-setup` key from TrueNAS and from its own memory. **Check:** the old key no longer works.
4. **Check:** pools, disks, apps and alerts appear in Fleet. If something is missing, Fleet names it, because the read-only role may not cover it.

**Manual steps, if you prefer or if Fleet cannot reach it**

1. **Apps > Discover Apps > Tailscale > Install.** Enter `{{name}}` as the hostname and paste the join key from Fleet. Uncheck **Userspace** and check **Host Network**. Confirm that `tailscale0` appears under **Network > Interfaces**.
2. **Credentials > Users:** create `pulse` without sudo or shell access.
3. **Credentials > Groups:** set that user's group to the **Read-Only Administrator** privilege.
4. Create an API key owned by `pulse` and paste it into Fleet. Fleet connects it to Pulse and does not keep it.
5. **System > Advanced Settings > Syslog:** add both log servers with TCP, and turn on audit logs.

# G14. Log server

You need two, on different machines and preferably different providers. Neither should be the central machine.

1. **You:** choose the role `log` when adding each machine (G3).
2. **Fleet:** deploys VictoriaLogs through Dokploy, private to the tailnet, with 30 days of retention and a disk limit of 70%.
3. **Fleet:** offers to start sending logs from all machines. **You:** choose **Yes**.
4. **Fleet:** tests it by stopping one server for a few minutes and checking that nothing is missing afterwards. TrueNAS may leave a gap.
5. **Fleet:** after a week, reports how much space logs use and suggests a limit.

# G15. macOS and anything else

1. **You:** enter a name, role and location.
2. **You:** install Tailscale from tailscale.com/download and sign in, then pick the device in Fleet.
3. **You:** on macOS, run the one command Fleet shows, which installs the Pulse agent.
4. **Check:** stats appear. Devices without an agent show online or offline only.

Fleet does not change settings on these devices.

# G16. Reinstalling a machine

Erases everything on it. Keeps its name, identifier, notes and costs in Fleet.

1. **You:** open the machine in Fleet and check **Services**. Move or back up everything listed, including data outside containers.
2. **You:** test that the backup opens. An untested backup may not work.
3. **You:** choose **Prepare for reinstall**. Fleet removes the old entries from Dokploy, Pulse and Tailscale after you confirm each one.
4. **You:** reinstall the system from the provider's panel, or from USB at home.
5. **You:** continue with G3, G5 or G7. Fleet keeps the existing name. The SSH fingerprint will be different, which is expected this time only.

# G17. Changing role or location

1. **You:** open the machine and choose **Change role or location**.
2. **Fleet:** suggests a new identifier and lists what will change. The name stays the same.
3. **You:** confirm. Fleet creates the new DNS record, checks it, then removes the old one that it created.
4. **You:** update anything that used the old identifier, such as bookmarks or configuration files. Fleet keeps the old identifier in the history and never reuses it.
5. **Fleet:** if the new role changes which ports may be public, shows the difference and asks before applying it.

A provider cannot usually move a server. If you are replacing it with one elsewhere, add the new one with G3 and retire the old one.

# G18. Retiring a machine

1. **You:** open **Services** and move everything still running.
2. **Fleet:** lists the domain names that still point at it. **You:** move them to another machine. Also check for backups that go to it, and other machines that connect to it.
3. **You:** make a final backup and test it.
4. **You:** stop the services and wait a few days. If nothing breaks, continue.
5. **You:** choose **Retire**. After you confirm each one, Fleet removes its DNS records, Tailscale device, Dokploy server and Pulse entry.
6. **You:** delete any DNS record Fleet did not create. A record pointing at an address you have given up can be used by its next owner.
7. **You:** erase the disks. Rented: reinstall the system from the provider's panel. At home: use the disk maker's secure erase tool before selling or recycling.
8. **You:** cancel it with the provider, and check that the renewal is off.

Fleet keeps the record, and never reuses the name or identifier.

# G19. Locked out

Keep a copy of this guide outside Fleet, because Fleet may be unreachable when you need it.

**Try these in order**

1. Is Tailscale connected on **your own computer**? Run `tailscale status`.
2. Can you reach other machines? If none respond, the problem is on your side, or Tailscale has an outage: check status.tailscale.com.
3. Try the address instead of the name: `ssh {{admin_user}}@{{tailnet_ip}}`. Then try the normal SSH server, which does not depend on Tailscale's SSH rules: `ssh -p 5822 {{admin_user}}@{{tailnet_ip}}`.
4. In the Tailscale admin console, is the machine listed, connected, tagged `tag:server` and not expired? Did the access policy change recently? You can undo a policy change there.
5. If lockdown was running, wait 5 minutes. It undoes itself.

**Then use the console**

6. Open the provider's console, or connect a keyboard and screen at home. Log in as `{{admin_user}}` with its console password, if you saved it.
7. Restart Tailscale:
   ```
   sudo systemctl restart tailscaled
   tailscale status
   ```
8. If it is logged out, create a key in Fleet or the Tailscale admin console, then run:
   ```
   sudo tailscale up --ssh --hostname={{name}} --auth-key=<new key>
   ```
9. If UFW is blocking you, `sudo ufw status verbose` shows its rules. If Tailscale cannot be fixed quickly, bring back normal SSH:
   ```
   sudo fleet-restore-ssh
   ```
   This puts back the firewall and SSH settings from before lockdown. Run lockdown again from Fleet once Tailscale works.

**If you did not save the console password, or it does not work:** start the provider's rescue mode, mount the disk and reset the password. At home, use a USB stick with a live system.

**If the disk is full,** logins can fail. From the console, run `df -h`, then free space with `sudo journalctl --vacuum-size=200M`.

# G20. Router or network device

For routers, firewalls, switches and access points, at home or elsewhere. Fleet watches these and never changes them, because a mistake could cut off the whole network.

1. **You:** enter a name, the location, the brand and its address, such as `192.168.1.1`.
2. **Fleet:** checks it from the home gateway, and shows whether it is online, how fast it responds, and whether its admin page is reachable.
3. **You:** optional, for more detail:
   - **pfSense or OPNsense:** install the Tailscale package from its package manager. For pfSense, the Pulse agent can also be installed for full stats.
   - **OpenWrt:** install the `tailscale` package if there is enough space.
   - **Others,** such as UniFi, MikroTik or an internet provider's router: online status only.
4. **Fleet:** at home, looks at your home address from outside and lists any open ports, because a forwarded port or UPnP can expose a machine without you noticing.
5. **You:** save a copy of the router's settings and note where it is in the notes field. Never store its password in the notes.

# G21. Connecting Claude

Lets Claude see your machines and services. It cannot change anything.

1. **You:** in Fleet, open **Settings > Claude access** and turn it on.
2. **Fleet:** prepares the Tailscale rule for public access and shows the change. **You:** choose **Apply**.
3. **Fleet:** starts the public MCP server, checks it from outside, and shows its address.
4. **You:** in Claude, add a custom connector in the connector settings and paste the address.
5. **You:** choose **Connect**. A Fleet page opens, so the device you are using must be on Tailscale. Check that the page names `claude.ai`, then choose **Allow**. Afterwards, Claude works on any device.
6. **You:** test it by asking Claude, "Which of my servers has the most free memory?"

Hidden by default: IP addresses, open ports, log lines, security details and costs. You can turn each on in **Settings > Claude access**.

**To stop:** choose **Disconnect** in the same place. If you lose a device or your Claude account is accessed by someone else, do this first.

# G22. Using the bootstrap without Fleet

For setting up a machine before Fleet exists, or when Fleet is gone. Keep a copy of this guide outside Fleet.

**One machine**

1. **You:** in your clone of Fleet, run:
   ```
   ./bootstrap/install.sh --machine-only root@{{ip}}
   ```
   It leaves out Dokploy's panel and Fleet.

**Several machines at once**

1. **You:** install Ansible on your workstation. In your clone of Fleet, run:
   ```
   cd bootstrap
   cp hosts.example.yml hosts.yml
   ```
2. **You:** fill in the address, port, username and name in `hosts.yml`.
3. **You:** preview, then run it:
   ```
   ansible-playbook -i hosts.yml machine.yml --check --diff
   ansible-playbook -i hosts.yml machine.yml
   ```
   The preview is not complete on a new machine, because later steps depend on things that are not installed yet.
4. **You:** later, add the machine to Fleet as already in use. Fleet recognizes the setup.

**Rebuilding the central machine:** make sure the old one is off first, so two copies never run at once. Then run `./bootstrap/install.sh --restore <backup file> root@<new ip>` on your workstation.

# G23. Updating Fleet

1. **You:** when Fleet shows that a new version is out, open **Settings > Updates** and read what changed.
2. **You:** choose **Update Fleet**.
3. **Fleet:** waits for running jobs, makes a backup, installs the new version and reconnects. It is unavailable for under a minute. Your servers and apps are not affected.
4. **Check:** if the new version does not start properly, the old one comes back with your data, and Fleet says what went wrong.

**If something is wrong afterwards:** choose **Go back** within 7 days. Changes made in Fleet since the update are lost.

**If the button does not work,** run this on your workstation:
```
git pull && ./bootstrap/install.sh --update {{name}}
```

# G24. Moving a service to another machine

Changing where a name points moves your visitors, not your data. Move the service first.

1. **You:** in Dokploy, deploy the same service on the new machine, with the same domain name.
2. **You:** copy its data. For a service that changes data, such as one with a database, stop the old one first, then make the final copy. This is the start of your downtime.
3. **You:** in Fleet, open **Domains**, edit the record, and pick the new machine.
4. **Fleet:** delivers the HTTPS certificate to the new machine, checks that the service answers there, and warns about anything missing.
5. **You:** choose **Move**.
6. **Fleet:** changes the record, waits until public DNS shows it, and tests the site. This usually takes 10 to 20 minutes for everyone. The certificate is already on the new machine, so there should be no security warning.
7. **You:** open the site and check that your data is there.
8. **You:** if something is wrong, choose **Point back**. Anything saved on the new machine in the meantime is not copied back.
9. **You:** after a few days without problems, remove the service from the old machine.

# G25. SFTP storage

For a storage box or backup account that offers only an SFTP login. Fleet watches it and never changes anything on it.

1. **You:** if the provider allows extra logins, create a read-only one for Fleet. Then someone who got into Fleet could not delete your backups.
2. **You:** in Fleet, choose **Add a machine > SFTP storage**, and confirm the location, name and price.
3. **You:** open its tab **Storage**. Enter the host, port, user and folder. Then enter the password, or add Fleet's public key in the provider's panel.
4. **Fleet:** reads the server's fingerprint without logging in.
5. **You:** compare it with the one the provider publishes, and choose **Confirm the fingerprint**.
6. **Check:** Fleet logs in, lists the folder and shows the space. If the server does not say its size, enter it from your plan.
7. **You:** pick the folders that receive backups and how often each should get something new. **Fleet:** warns you if a backup stops arriving.

A recent file shows that a backup was saved, not that it works. Restore one from time to time to be sure.

# G26. Choosing what to buy

Fleet shows the short version when you pick a role. This is the full one. The sizes are starting points.

| Role | Look for | Do not pay extra for | Start with |
|---|---|---|---|
| **Applications** (`app`) | RAM, NVMe disk, fast cores | Very large disks | 4 vCPU, 8 GB RAM, 80 GB NVMe |
| **Proxy** (`prx`) | A location near your visitors, a good network, generous traffic | RAM, disk | 1 vCPU, 1 GB RAM, 10 GB |
| **Storage** (`sto`) | Low price per TB, RAID, generous traffic | Fast disks, CPU | 1 vCPU, 2 GB RAM, twice your data |
| **Logging** (`log`) | Disk space, traffic | CPU | 2 GB RAM, 50 GB SSD |
| **Management** (`mgt`), the central machine only | Reliability, snapshots, a web console | Speed | 2 to 4 vCPU, 4 GB RAM, 60 GB |
| **Proxmox** (`pve`) | RAM, cores, two matching NVMe disks, ECC memory, extra IPs | Location | Dedicated, 64 GB RAM |

**Notes for each**

- **Applications:** RAM usually runs out first, and a full machine is slow or crashes apps. Databases benefit most from NVMe.
- **Proxy:** traffic often counts twice, once in and once out. A site that sends 1 TB to visitors can use 2 TB here.
- **Storage:** use a different provider and location from the machines it protects. RAID covers a failed disk, not a deleted file or a closed account.
- **Logging:** everything arrives here from every machine, so check the traffic allowance.
- **Proxmox:** plan RAM as the total of all your VMs, plus about 4 GB, and more if you use ZFS. VMs that need their own public address need extra IPs, so check their price.

**Check before you buy, for any role**

1. **Full virtualization (KVM).** Avoid OpenVZ and LXC plans. Docker and Tailscale often do not work properly on them.
2. **Your own IPv4 address.** Very cheap "NAT" plans share one, so ports 80 and 443 are not yours. That rules out `app` and `prx`.
3. **A web console and a reinstall button.** They are your way back in.
4. **What happens at the traffic limit.** Some providers slow you down, others charge.
5. **Renewal price.** Many offers cost more after the first term.
6. **CPU limits.** "Shared" or "fair use" CPU slows down when others are busy. If you already have a machine there, check its benchmark history in Fleet first.
7. **A current Ubuntu LTS or Debian release** in the list of systems.

---

## Changelog

- **3.11.0** (2027-01-01 16:47 CST): The first-run setup is a panel on the dashboard that links to the pages of the settings.
- **3.9.0** (2026-12-29 04:53 CST): Fleet, Pulse and Dokploy get fixed addresses during the first-run setup.
- **3.8.1** (2026-12-29 04:42 CST): Fleet tests a login once when asked, instead of repeatedly.
- **3.8.0** (2026-12-29 04:41 CST): Removed Windows support.
- **3.7.1** (2026-12-29 04:36 CST): Renamed the monitoring role to management (`mgt`).
- **3.7.0** (2026-12-29 04:34 CST): Added a guide on what to buy for each role.
- **3.6.0** (2026-12-29 04:33 CST): Added a guide for SFTP storage. Log servers have their own role again.
- **3.5.2** (2026-12-29 04:31 CST): Log servers are now chosen in Settings and can share a storage machine.
- **3.5.1** (2026-12-29 04:21 CST): Certificates are now in place before a service moves.
- **3.5.0** (2026-12-29 04:18 CST): Added a guide for moving a service to another machine.
- **3.4.1** (2026-12-29 04:15 CST): Reserved names are typed, not uploaded.
- **3.4.0** (2026-12-29 03:29 CST): Reserved names are now added in the first-run setup.
- **3.3.0** (2026-12-29 03:28 CST): Added a guide for the update button.
- **3.2.0** (2026-12-29 03:23 CST): Installation, lockdown and rebuilding now run from your workstation.
- **3.1.0** (2026-12-29 03:18 CST): Installation now starts from a clone of the private repository.
- **3.0.0** (2026-12-28 21:43 CST): Replaced the first guides with a one-command installer and a first-run checklist inside Fleet. Added a guide for using the bootstrap without Fleet.
- **2.6.0** (2026-12-28 14:29 CST): Added a guide for connecting Claude.
- **2.5.0** (2026-12-28 14:22 CST): Matched the owner's existing bootstrap, with the normal SSH server on port 5822 over Tailscale.
- **2.4.0** (2026-12-28 14:16 CST): Fleet is now watched by an outside heartbeat service, so no second machine is needed for it.
- **2.3.0** (2026-12-28 14:11 CST): Added an order card, so the hostname is chosen before buying a server.
- **2.2.0** (2026-12-28 13:38 CST): Added `ssh-copy-id` instructions for machines you can already log in to.
- **2.1.0** (2026-12-28 13:36 CST): The console step is now only a fallback for when SSH does not work.
- **2.0.0** (2026-12-28 13:32 CST): Rewritten so Fleet does most of the work. Added password and SSH key connections, ordering with a key before the IP is known, the home gateway, home and rented Proxmox, routers, and automatic TrueNAS setup.
- **1.0.0** (2026-12-28 13:03 CST): First version, with 19 guides and 6 shared blocks.
