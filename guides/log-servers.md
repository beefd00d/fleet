---
title: Log servers
version: 1.4.0
created: 2027-01-01 03:52 CST
modified: 2027-01-02 04:44 CST
tested:
tested_versions:
---

**Your part:** two machines with the role **Logging**, one click on each to install the log server, and one click to send the logs of all machines there.

Each of the two keeps a full copy, so you can lose one without losing any logs. Choose different providers and locations if you can. Neither may be the Fleet host, the machine that Fleet runs on, or a machine that keeps backups.

## Steps

1. **You:** add two machines with the role **Logging**, and let Fleet set them up. 1 to 2 vCPU, 2 GB of RAM and 50 GB of disk are enough to start with.
2. **You:** open **Settings > Integrations**, and under **Log servers** choose **Install the log server** for the first one. This takes a few minutes. Then do the same for the second, before you go on: with only one, there is only one copy, and every machine has to be told again about the second.
3. **Fleet:** installs VictoriaLogs, reachable only on your tailnet. It keeps logs for 30 days, and uses at most 70% of the disk.
4. **You:** choose **Send from all machines**. Fleet starts one job for each machine. Do this again after you add a log server.
   For a TrueNAS system, [set it up](truenas.md) after that, even if Fleet has set it up before.
5. **You:** for the Fleet host, run this, because Fleet never changes the machine that it runs on:

```sh On your workstation, in the Fleet folder
./bootstrap/install.sh --logs root@<address of the Fleet host>
```

   **Settings > Integrations** shows that it sends its logs about 10 minutes later.

6. **You:** choose **Test** for one log server, and then for the other. Fleet stops it for 3 minutes, writes lines meanwhile, and then checks that none is missing. Logs from TrueNAS may have a gap.
7. **Fleet:** tells you a week later how much space the logs use, and whether the disks are large enough.

A machine that you add later sends its logs as soon as it is set up.

## What happens when a log server is down

The other log server continues. Each machine keeps the missing lines: up to 2 GB for each log server, or 5% of the disk if that is less, but never under 500 MB. **Settings > Integrations** shows how long that lasts. After that, the oldest lines are deleted, and the **Checks** page shows a finding.

TrueNAS keeps nothing: what it sends while a log server is down is only on the other one.

Fleet tells you if nothing from a machine has arrived on a log server for more than 15 minutes. That can take up to 20 minutes, because Fleet looks every 5 minutes. After a log server was down or its disk was full, it can take up to 25 minutes from when it works again. **Check now** on a machine looks at once, but does not shorten the 15 minutes.

Fleet continues to find silent machines with the log server that works. If none works, the check is unknown and says why. If a log server fails for more than an hour, all the time or again and again, you get one message. The finding ends after at least an hour without a failure, and a failure after that is a new message.

## How long logs are kept

Up to 30 days, or until the logs use 70% of the disk. Then the oldest day is deleted. The two newest days are never deleted, so a machine that writes very much can fill the disk beyond that limit. When only 5% of the disk is free, the log server accepts no more logs until you free up some space, and you get a message.

## Two machines with one ID

Every Linux has an ID in `/etc/machine-id`. A copy of a virtual machine has the same ID, and then Fleet cannot tell their logs apart. Give the copy a new ID. The machine restarts:

```sh On the copy
sudo sh -c 'rm /etc/machine-id /var/lib/dbus/machine-id; systemd-machine-id-setup && systemctl reboot'
```

## If something goes wrong

- **The log server was started, but nothing responds:** your Tailscale policy must allow `tag:fleet` and `tag:server` to reach `tag:server` on port 9427. TrueNAS needs port 5514.
- **A log server responds without a token:** another program listens on port 9427 of that machine. Find it with `sudo ss -ltnp`.
- **The clock of a machine is wrong:** log servers discard lines that are dated later than tomorrow (UTC) or older than 30 days. Lines with a time in the future are a finding on the machine, and until that time has passed, Fleet may not notice that its logs stop. Check `timedatectl` on the machine.
- **A test line did not arrive:** on the machine, run `journalctl -u vlagent -u systemd-journal-upload`.
- **The disk of a log server is nearly full:** it accepts no more logs, and the machines keep them. Free up some space, or use a larger disk and choose **Install again**.
- **The log server discards new lines:** run `sudo systemctl restart fleet-log-store` on it, then choose **Install again**. Lines from that time are only on the other log server.
- **You have to rebuild a log server:** it receives only new logs. "Rebuilding a log server" in `docs/operations.md` explains how to copy the older days from the other one.
- **The log server tokens cannot be decrypted:** Fleet's secret key has changed, for example after a restore on a new machine. Restore the old key. Without it, "New tokens for the log servers" in `docs/operations.md` says what to do.
