---
title: A router or another network device
version: 1.1.0
created: 2026-12-31 08:24 CST
modified: 2026-12-31 09:39 CST
tested:
tested_versions:
---

**Your part:** enter its name and address. Fleet watches it and never changes anything on it, because a mistake could cut off the whole network.

## Steps

1. **You:** for a device at home, first set up a machine there as the [home gateway](machines-at-home.md). Fleet asks the device from it.
2. **You:** add the device. Choose **Router, firewall, switch or access point**, the location, the brand and its address, such as `192.168.1.1`.
3. **You:** wait up to 5 minutes. Its page then has **Network check**: whether it is online, how fast it answers, and whether its page for the settings answers.

Fleet needs no password of the device. Do not write one into the notes.

A device that has never answered is shown as not known, and not as down. Some answer nobody, for which nothing can be done here.

## Open ports at home

Once a day Fleet connects from outside to the public address of your home and lists the ports that answer, under **Open ports at home** on the page of the home gateway. A forwarded port, or a program that opened one by itself (UPnP), can let the internet in without you noticing.

- **Your address stays private:** Fleet shows and saves it nowhere, and asks the gateway for it each time.
- **Not every port:** it asks about a hundred that are often open, and only over IPv4. An empty list is a good sign and no proof.
- **New ports:** each open port is a finding of the gateway under **Checks**. A new one is critical, and Fleet tells you at once. What it finds the first time is a warning in the daily summary.
- **A port that you opened on purpose:** choose **This is expected** at its finding. Fleet tells you again only when the port was closed for more than a day and opens again.
- **A port that you did not open:** look for forwarded ports and UPnP in the settings of your router.
- **A shared address:** when your provider gives one address to several customers, the port can belong to somebody else.

## Afterwards

Save a copy of the settings of the router, and write into the notes where it is.
