---
title: Machines at home
version: 1.0.0
created: 2026-12-31 08:24 CST
modified: 2026-12-31 08:24 CST
tested:
tested_versions:
---

**Your part:** one machine at home joins your tailnet with a command. After that, Fleet reaches every other machine there through it, with only an address and a password.

Fleet runs outside your home, and your router keeps it out. The first machine lets it in. That machine is the **home gateway**.

## Before you start

- **The first one:** a machine that is always on, with Debian or Ubuntu. It can do other work too.
- **On each other machine:** an SSH server, and a user with a password. Debian and Ubuntu offer both during the installation.
- **An address that stays:** give each machine a fixed address in the settings of your router, often called a DHCP reservation.

## The first machine

1. **You:** add it. Answer **Is it rented or at home?** with **At home**, and enter its address in your home network, such as `192.168.1.10`.
2. **You:** press **Set up** and follow [A machine whose SSH does not work](machine-without-ssh.md#steps) from step 3 to the end.
3. **You:** when the setup has ended, open its page and turn on **Home gateway**.

A new address of the home network on this machine does not matter. Fleet uses its Tailscale address.

## The others

1. **You:** add the machine with the same location as the first one, and with its address in your home network.
2. **You:** press **Set up**. The form says through which machine Fleet connects. Enter the user and the password, and press **Continue**.
3. **You:** compare the fingerprint at the machine itself. This matters more here than for a rented machine: the connection goes through the gateway, and only the fingerprint shows that nothing changed it on the way.
4. **You:** read what Fleet will do, and press the button that begins with **Set up**.

When the Tailscale client is in **Settings > Integrations**, Fleet installs Tailscale and connects directly from then on. Without it the machine stays behind the gateway, and that works too.

## Two homes

Each location is one home with one gateway. For a second home choose another city, also when it is near. Both homes can use the same addresses: Fleet asks the gateway of the right one.

## If something goes wrong

- **The home gateway does not answer over Tailscale:** turn it on. When it is on, look in Tailscale's list of machines whether its key has expired. For the gateway, use **Disable key expiry** there.
- **The machine does not answer:** the router may have given it another address. Look there, then press **Change the connection** and **Use a different address**.
- **The fingerprint has changed:** the machine was installed again, or another device has its address now. Do not accept it before you know which.
- **No machine at this home is the home gateway:** the two machines have different locations, or **Home gateway** is off.

## Afterwards

- Do not forward ports from your router to these machines. To publish a service, use a rented machine with the role for a reverse proxy.
- A machine that you often switch off: turn **Always on** off on its page. It is then grey when it is off, and nothing warns you.
- Fleet looks once a day which ports of your home the internet reaches: [A router or another network device](network-devices.md#open-ports-at-home).
