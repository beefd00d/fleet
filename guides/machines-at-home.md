---
title: Machines at home
version: 1.1.0
created: 2026-12-31 08:24 CST
modified: 2027-01-01 16:27 CST
tested:
tested_versions:
---

**Your part:** add one machine at home to your tailnet with a command. Fleet then reaches every other machine there through it, with only an address and a password.

Fleet runs outside your home, and your router blocks it. The first machine gives it access. That machine is the **home gateway**.

## Before you start

- **The first one:** a machine that is always on, with Debian or Ubuntu. It can be used for other things too.
- **On each other machine:** an SSH server, and a user with a password. Debian and Ubuntu offer both during the installation.
- **A fixed address:** give each machine one in your router's settings, often called a DHCP reservation.

## The first machine

1. **You:** add it. Answer **Is it rented or at home?** with **At home**, and enter its address in your home network, such as `192.168.1.10`.
2. **You:** press **Set up** and follow [A machine whose SSH does not work](machine-without-ssh.md#steps) from step 3 to the end.
3. **You:** when the setup has finished, open its page and turn on **Home gateway**.

It does not matter if this machine's home network address changes. Fleet uses its Tailscale address.

## The others

1. **You:** add the machine with the same location as the first one, and its address in your home network.
2. **You:** press **Set up**. The form says which machine Fleet connects through. Enter the user and the password, and press **Continue**.
3. **You:** compare the fingerprint at the machine itself. This matters more here than for a rented machine: the connection goes through the gateway, and only the fingerprint shows that nothing changed it on the way.
4. **You:** read what Fleet will do, and press the button that begins with **Set up**.

If the Tailscale OAuth client is in **Settings > Integrations**, Fleet installs Tailscale and connects directly from then on. Without it, the machine stays behind the gateway, which also works.

## Two homes

Each location is one home with one gateway. For a second home, choose a different city, even if it is nearby. Both homes can use the same addresses: Fleet uses the gateway of the right one.

## If something goes wrong

- **The home gateway does not respond over Tailscale:** turn it on. If it is on, check in Tailscale's list of machines whether its key has expired. Use **Disable key expiry** there for the gateway.
- **The machine does not respond:** the router may have given it a different address. Check there, then press **Change the connection** and **Use a different address**.
- **The fingerprint has changed:** the machine was reinstalled, or a different device now has its address. Do not accept it until you know which.
- **No machine at this home is the home gateway:** the two machines have different locations, or **Home gateway** is off.

## Afterwards

- Do not forward ports from your router to these machines. To publish a service, use a rented machine with the reverse proxy role.
- For a machine that you often turn off, turn off **Always on** on its page. It is then gray when it is off, and you get no warning.
- Once a day, Fleet checks which ports of your home can be reached from the internet: [A router or another network device](network-devices.md#open-ports-at-home).
