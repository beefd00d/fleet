---
title: A router or another network device
version: 1.2.0
created: 2026-12-31 08:24 CST
modified: 2027-01-01 16:27 CST
tested:
tested_versions:
---

**Your part:** enter its name and address. Fleet monitors it and never changes anything on it, because a mistake could cut off the whole network.

## Steps

1. **You:** for a device at home, first set up a machine there as the [home gateway](machines-at-home.md). Fleet checks the device from there.
2. **You:** add the device. Choose **Router, firewall, switch or access point**, the location, the brand and its address, such as `192.168.1.1`.
3. **You:** wait up to 5 minutes. Its page then has **Network check**: whether it is online, how fast it responds, and whether its settings page responds.

Fleet does not need the device's password. Do not write it in the notes.

A device that has never responded is shown as unknown, not as down. Some devices are configured not to respond, and Fleet cannot change that.

## Open ports at home

Once a day Fleet connects from outside to the public address of your home and lists the ports that respond, under **Open ports at home** on the page of the home gateway. A forwarded port, or a program that opened one automatically (UPnP), can let the internet in without you noticing.

- **Your address stays private:** Fleet does not show or save it, and asks the gateway for it each time.
- **Not every port:** Fleet checks about a hundred that are often open, and only over IPv4. An empty list is a good sign, but not proof.
- **New ports:** each open port is a finding on the gateway's **Checks** tab. A new one is critical, and Fleet tells you immediately. Ports found the first time are a warning in the daily summary.
- **A port that you opened on purpose:** choose **This is expected** next to its finding. Fleet tells you again only if the port was closed for more than a day and opens again.
- **A port that you did not open:** look for forwarded ports and UPnP in your router's settings.
- **A shared address:** if your provider gives one address to several customers, the port may belong to someone else.

## Afterwards

Save a copy of the router's settings, and write in the notes where it is.
