---
title: VMs and containers on a Proxmox node
version: 1.0.0
created: 2026-12-30 06:45 CST
modified: 2026-12-30 07:22 CST
tested:
tested_versions:
unavailable: Fleet finds the VMs and containers of a node by itself and shows them on the page of the node. They are not added or set up by hand.
---

## What you see today

**Fleet:** looks at every Proxmox node every 5 minutes, and lists its guests under **Guests** on the page of the node. They are not in the list of machines. Fleet changes nothing in them.

## What you do yourself

**You:** create, update and protect guests in the panel of Proxmox, as before. The setup of the node leaves them alone: [Adding a new Proxmox node](adding-a-proxmox-node.md).
