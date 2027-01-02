---
title: VMs and containers on a Proxmox node
version: 1.1.0
created: 2026-12-30 06:45 CST
modified: 2027-01-01 16:27 CST
tested:
tested_versions:
unavailable: Fleet finds a node's VMs and containers automatically and shows them on the node's page. They are not added or set up manually.
---

## What you see today

**Fleet:** checks every Proxmox node every 5 minutes, and lists its guests under **Guests** on the node's page. They are not in the list of machines. Fleet does not change anything in them.

## What you do yourself

**You:** create, update and protect guests in the Proxmox panel, as before. The node's setup does not touch them: [Adding a new Proxmox node](adding-a-proxmox-node.md).
