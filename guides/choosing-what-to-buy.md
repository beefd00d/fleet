---
title: Choosing what to buy
version: 1.4.0
created: 2026-12-29 19:00 CST
modified: 2027-01-01 16:38 CST
tested:
tested_versions:
---

Fleet shows a short version when you choose a role. This is the full version. The sizes are starting points.

| Role | Look for | Do not pay extra for | Start with |
|---|---|---|---|
| **Applications** (`app`) | RAM, NVMe disk, fast cores | Very large disks | 4 vCPU, 8 GB RAM, 80 GB NVMe |
| **Proxy** (`prx`) | A location near your visitors, a good network, generous traffic | RAM, disk | 1 vCPU, 1 GB RAM, 10 GB |
| **Storage and backups** (`sto`) | Low price per TB, RAID, generous traffic | Fast disks, CPU | 1 vCPU, 2 GB RAM, twice your data |
| **Logging** (`log`) | Disk space, traffic | CPU | 2 GB RAM, 50 GB SSD |
| **Management** (`mgt`), only for the Fleet host, the machine that Fleet runs on | Reliability, snapshots, a web console | Speed | 2 to 4 vCPU, 4 GB RAM, 60 GB |
| **Proxmox node** (`pve`) | RAM, cores, two matching NVMe disks, ECC memory, extra IPs | Location | Dedicated, 64 GB RAM |
| **TrueNAS** (`nas`) | Matching disks, RAM, ECC memory, a disk controller without its own RAID | CPU speed, disk speed | Dedicated, 16 GB RAM, 2 or more matching disks, and a small disk for the system |

## Notes for each

- **Applications:** RAM usually runs out first, and a full machine is slow or crashes apps. Databases benefit most from NVMe.
- **Proxy:** traffic often counts twice, once in and once out. A site that sends 1 TB to visitors can use 2 TB here.
- **Storage:** use a different provider and location than the machines it protects. RAID covers a failed disk, not a deleted file or a closed account.
- **Logging:** everything arrives here from every machine, so check the traffic allowance.
- **Proxmox:** plan RAM as the total of all your VMs, plus about 4 GB, and more if you use ZFS. VMs that need their own public address need extra IPs, so check their price.

## Check before you buy, for any role

1. **Full virtualization (KVM).** Avoid OpenVZ and LXC plans. Docker and Tailscale often do not work properly on them.
2. **Your own IPv4 address.** Very cheap "NAT" plans share one, so ports 80 and 443 are not yours. That rules out `app` and `prx`.
3. **A web console and a reinstall button.** You need them to get back in if you are locked out.
4. **What happens at the traffic limit.** Some providers slow you down, others charge.
5. **Renewal price.** Many offers cost more after the first term.
6. **CPU limits.** "Shared" or "fair use" CPU slows down when others are busy. If you already have a machine there, check its benchmark history in Fleet first.
7. **The system.** This does not apply to Proxmox and TrueNAS, which are systems of their own. The provider's list must include Debian 13, Ubuntu 24.04 or Ubuntu 26.04, on x86-64. ARM does not work.

## What a benchmark of Fleet uses

The **Benchmarks** tab of a machine shows how fast it is, and whether it is getting slower. Fleet measures once a month, and whenever you press **Benchmark now**.

- **Traffic:** the network test uses at most 10 GB per run, in and out combined, or 1% of the traffic allowance if that is less. Change the limit in **Settings > Benchmarks**.
- **Off:** the network test does not run at home, or if Fleet does not know the allowance. Enter the allowance on the **Costs and traffic** tab, or turn the test on for the machine.
- **Load:** CPU and disk are busy for about 4 minutes. The test file is 2 GB, and up to 10 GB are written in total. Some providers limit heavy use.
- **No result:** there is no speed if the connection is too fast for the limit or the server is busy. The tab says which it was.
- **Changing the plan:** press **Benchmark now** before and after the change to see the difference.
