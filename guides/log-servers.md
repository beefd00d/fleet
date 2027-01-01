---
title: Log servers
version: 1.2.0
created: 2027-01-01 03:52 CST
modified: 2027-01-01 10:24 CST
tested:
tested_versions:
---

**Your part:** two machines with the role `log`, one click on each to install the log server, and one click to send the logs of all machines there.

Each of the two gets a full copy, so you can lose one without losing a log. Choose different providers and places if you can. Neither may be the central machine, or a machine that keeps backups.

## Steps

1. **You:** add two machines with the role `log`, and let Fleet set them up. 1 to 2 vCPU, 2 GB of RAM and 50 GB of disk are enough to start with.
2. **You:** open **Settings > Integrations**, and under **Log servers** choose **Install the log server** for the first one. It takes a few minutes. Then do the same for the second.
3. **Fleet:** installs VictoriaLogs, reachable only on your tailnet. It keeps logs for 30 days, and uses at most 70% of the disk.
4. **You:** choose **Send from all machines**. Fleet starts one job for each machine. Do this again after you add a log server.
   For a TrueNAS system, [set it up](truenas.md) after that, also when Fleet has set it up before.
5. **You:** for the central machine, run this, because Fleet never changes the machine that it runs on:

```sh On your workstation, in the folder of Fleet
./bootstrap/install.sh --logs root@<address of the central machine>
```

6. **You:** choose **Test** for one log server, and then for the other. Fleet stops it for 3 minutes, writes lines meanwhile, and shows that none is missing afterwards. TrueNAS may leave a gap.
7. **Fleet:** tells you a week later how much space the logs use, and whether the disks are large enough.

A machine that you add later sends its logs from its setup on.

## What happens when a log server is away

The other one goes on. What is missing waits on each machine: up to 2 GB for each log server, or 5% of the disk where that is less, but never under 500 MB. **Settings > Integrations** says how long that lasts. After that the oldest lines are thrown away, and the page **Checks** says so.

TrueNAS keeps nothing: what it sends while a log server is away is only on the other one.

## Two machines with one ID

Every Linux has an ID in `/etc/machine-id`. A copy of a virtual machine has the same one, and then nobody can tell their logs apart. Give the copy a new one. The machine restarts:

```sh On the copy
sudo sh -c 'rm /etc/machine-id /var/lib/dbus/machine-id; systemd-machine-id-setup && systemctl reboot'
```

## If something goes wrong

- **The log server was started, but nothing answers:** your Tailscale policy has to let `tag:fleet` and `tag:server` reach `tag:server` on port 9427. TrueNAS needs port 5514.
- **A log server answers something without a token:** another program listens on port 9427 of that machine. Look with `sudo ss -ltnp`.
- **The clock of a machine is wrong:** log servers throw away lines that are more than 2 days ahead or older than 30 days. Look at `timedatectl` on the machine.
- **A test line did not arrive:** look on the machine with `journalctl -u vlagent -u systemd-journal-upload`.
- **The disk of a log server is nearly full:** it takes no more logs, and the machines keep them. Free some space, or use a larger disk and choose **Install again**.
- **You have to build a log server anew:** it gets only new logs. "Rebuilding a log server" in `docs/operations.md` says how to copy the older days from the other one.
- **The tokens of the log servers cannot be opened:** Fleet's secret key is another one, such as after a restore on a new machine. Put the old key back. Without it, "New tokens for the log servers" in `docs/operations.md` says what to do.
