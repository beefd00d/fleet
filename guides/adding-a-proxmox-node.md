---
title: Adding a new Proxmox node
version: 1.5.0
created: 2026-12-30 03:35 CST
modified: 2026-12-30 15:23 CST
tested: 2026-12-30
tested_versions: Proxmox VE 9
tested_limits: The nodes were virtual machines with made-up public addresses, and a key took the place of the sign-in link of Tailscale. IPv6 was not tested. The firewall that closes every port of a node came after this test.
---

**Your part:** install Proxmox, then connect it. Fleet does the rest, in about 5 minutes. It does not update Proxmox, restart the node or touch a guest.

## Before you start

- In **Settings > Integrations**, enter the Tailscale client. Without it, Fleet closes nothing, and passwords stay on.
- Know how to open the provider's console. Together with Tailscale it is your way in afterwards.

## Steps

1. **You:** install Proxmox VE 9 with the provider's template or its installer, and choose a password for `root`.
2. **You:** choose **Add a machine**, and **Rented, or somewhere else**. Under **What is it?** choose **Dedicated server**, or **VPS** for a rented virtual one. Enter the public IP address. For a node at home, choose **At home** instead, and connect it as in [A machine whose SSH does not work](machine-without-ssh.md#a-proxmox-node). Under **What is it for?** choose **Proxmox node**. Confirm the location and choose a name. The name is for Fleet and your tailnet. The node keeps the name that it has in Proxmox.
3. **You:** on the page of the machine, press **Set up**. Leave the port at 22 and the user at `root`, choose **With a password**, enter it and continue. Compare the fingerprint and continue. Fleet then tests the login and shows everything that it will do. Start it with the button at the end.
4. **Fleet:** checks that this is Proxmox VE 9, then:
   - switches to the no-subscription package source, unless you have a subscription
   - sets the clock of the node to UTC. Guests keep their own clocks
   - creates your user, and adds your SSH keys for it and for `root`
   - joins your tailnet, and logs in over it to prove that it works
   - refuses passwords over SSH. `root` still gets in with a key
   - closes the panel, SSH, the consoles and rpcbind to the internet with Proxmox's own firewall
   - creates an account that can only look, for monitoring later
   - creates the names of the node in DNS
   - reads the hardware, the storage and the guests
5. **You:** open the panel at the new address on the page of the machine, such as `https://atlas.example-tailnet.ts.net:8006`. The old address does not answer any more. The browser warns about the certificate, as before.
6. **You:** in the panel, turn on two-factor sign-in for `root`, install the updates when it suits you, and set up backups. Fleet does not do these yet.

## When SSH is closed to the internet already

This is so when Fleet's roles were run on the node by hand. The node must be on your tailnet, listen on port 5822 and have Fleet's key for your user. On the first screen of the setup, choose **SSH does not work on this machine**, then **Find it on the tailnet**, or enter its Tailscale address there. Enter your user, and choose **With Fleet's key**. The setup then changes only what is still missing.

## If something goes wrong

- The two steps that close something undo themselves when Fleet cannot log in any more. Wait 5 minutes, then use **Run again** on the page of the job.
- **Firewall skipped:** Fleet leaves it alone on a node of a cluster, on a node at home, when somebody has set it up already, and when a guest has its own firewall switched on. The note says what to do.
- **The node has a new address in Tailscale:** **Run again** fails after 10 minutes, because Fleet looks for the old one. Press **Set up** on the page of the node instead.
- **The Tailscale key expires:** this can happen when you added the node to your tailnet yourself. Turn off key expiry for it in the Tailscale admin console, then use **Run again**.
- **Locked out later:** log in as `root` in the provider's console and run `pvesh set /cluster/firewall/options --enable 0`. The panel and SSH then answer on the public address again, SSH with a key only. For passwords too, read [Locked out](locked-out.md#a-proxmox-node). When Tailscale works again, use **Run again**.

## Good to know

- Virtual machines and containers are under **Guests** on the page of the node. Fleet looks every 5 minutes. You enter nothing, and one that is deleted leaves the list after a week.
- The addresses of a virtual machine that gets them by DHCP need the QEMU guest agent: install `qemu-guest-agent` in it, and turn on **QEMU Guest Agent** in its options in Proxmox.
- In a cluster, the nodes share the SSH keys of `root`. Setting up one node lets you and Fleet into all of them.
- To make a cluster, do it before the setup or over the tailnet, because the nodes no longer reach each other's panel over the internet.
