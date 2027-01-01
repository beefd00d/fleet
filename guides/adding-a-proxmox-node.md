---
title: Adding a new Proxmox node
version: 1.7.0
created: 2026-12-30 03:35 CST
modified: 2027-01-01 16:38 CST
tested: 2026-12-30
tested_versions: Proxmox VE 9
tested_limits: The nodes were virtual machines with made-up public addresses, and a key was used instead of the Tailscale sign-in link. IPv6 was not tested. The firewall that closes every port of a node came after this test.
---

**Your part:** install Proxmox, then connect it. Fleet does the rest, in about 5 minutes. It does not update Proxmox, restart the node or touch a guest.

## Before you start

- Enter the Tailscale OAuth client in **Settings > Integrations**. Without it, Fleet closes nothing, and passwords stay on.
- Know how to open the provider's console. Afterwards, you log in over Tailscale or through this console. At home, the home network also works.

## Steps

1. **You:** install Proxmox VE 9 with the provider's template or its installer, and choose a password for `root`.
2. **You:** choose **Add a machine**, and **Rented, or somewhere else**. Under **What is it?** choose **Dedicated server**, or **VPS** for a rented virtual one. Enter the public IP address. For a node at home, choose **At home** instead, and connect it as in [A machine whose SSH does not work](machine-without-ssh.md#a-proxmox-node). Under **What is it for?** choose **Proxmox node**. Confirm the location and choose a name. The name is for Fleet and your tailnet. The node keeps its name in Proxmox.
3. **You:** on the machine's page, press **Set up**. Leave the port at 22 and the user at `root`, choose **With a password**, enter it and continue. Compare the fingerprint and continue. Fleet then tests the login and shows everything it will do. Start it with the button at the end.
4. **Fleet:** checks that this is Proxmox VE 9, then:
   - switches to the no-subscription package repository, unless you have a subscription
   - sets the node's clock to UTC. Guests keep their own clocks
   - creates your user, and adds your SSH keys for it and for `root`
   - joins your tailnet, and logs in over it to confirm that it works
   - turns off passwords over SSH. `root` can still log in with a key
   - closes every port of the node with Proxmox's own firewall, except to your tailnet and to guests on private bridges. At home, SSH and the panel also stay open to the home network
   - creates a read-only account for monitoring
   - creates the node's DNS names
   - gives that account to Pulse, if Pulse is connected to Fleet
   - reads the hardware, the storage and the guests
5. **You:** open the panel at the new address on the machine's page, such as `https://atlas.example-tailnet.ts.net:8006`. The old address no longer responds. The browser warns about the certificate, as before.
6. **You:** in the panel, turn on two-factor sign-in for `root`, install the updates when it suits you, and set up backups. Fleet does not do this yet.

## When SSH is already closed to the internet

This is the case when Fleet's roles were run on the node manually. The node must be on your tailnet, listen on port 5822 and have Fleet's key for your user. On the first screen of the setup, choose **SSH does not work on this machine**, then **Find it on the tailnet**, or enter its Tailscale address there. Enter your user, and choose **With Fleet's key**. The setup then changes only what is still missing.

## If something goes wrong

- The two steps that close something are undone automatically if Fleet can no longer log in. Wait 5 minutes, then press **Run again** on the job's page.
- **Firewall skipped:** Fleet leaves the firewall alone on a node in a cluster, on a node at home whose network it does not know, if the firewall is already set up, and if a guest has its own firewall turned on. The note says what to do.
- **The node's page says that the setup could not connect it to Pulse:** the node is set up. Fix the problem named in the warning, then press **Add to Pulse again** there.
- **The node has a new address in Tailscale:** **Run again** fails after 10 minutes, because Fleet still uses the old one. Press **Set up** on the node's page instead.
- **The Tailscale key expires:** this can happen if you added the node to your tailnet yourself. Turn off key expiry for it in the Tailscale admin console, then press **Run again**.
- **Something on the node no longer responds:** its port is closed. To open a port intentionally, open "Datacenter", then "Firewall", in the panel, press "Add", and enter the direction `in`, the action `ACCEPT`, the protocol and the port. Tick the box "Enable". Fleet never removes your rules. Add it there and not at the node: the node's rules come first, and one that is too broad would open SSH and the panel.
- **Guests on a private bridge get no address or names from the node:** Fleet leaves open only bridges that existed during the setup and have no network card attached. The output of the firewall step names the others, which it closed. Add a rule like the one above with the bridge as the interface, and without a port.
- **Locked out later:** log in as `root` in the provider's console and run `pvesh set /cluster/firewall/options --enable 0`. The panel and SSH then respond on the public address again, SSH with a key only. For passwords too, read [Locked out](locked-out.md#a-proxmox-node). When Tailscale works again, use **Run again**.

## Good to know

- Virtual machines and containers are under **Guests** on the node's page. Fleet checks every 5 minutes. You do not enter anything, and a deleted guest leaves the list after a week.
- Fleet can show the addresses a virtual machine gets by DHCP only with the QEMU guest agent: install `qemu-guest-agent` in it, and turn on **QEMU Guest Agent** in its options in Proxmox.
- In a cluster, the nodes share the SSH keys of `root`. Setting up one node gives you and Fleet access to all of them.
- If you want a cluster, create it before the setup or over the tailnet, because the nodes can no longer reach each other's panel over the internet. A node that joins later takes over most of the first node's closed firewall. Add it to the tailnet first, and add a rule for the interface `tailscale0` under Datacenter.
- Guest ports are not affected. Ports that the node forwards to a guest stay open too.
