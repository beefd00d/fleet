---
title: Scheduled tasks
version: 1.10.0
created: 2027-01-01 14:33 CST
modified: 2027-01-02 04:44 CST
tested:
tested_versions:
---

**Your part:** nothing. Every task has a schedule from the start, and all but the restart window are on. Change it in **Settings > Schedules**, or for one machine on its **Schedules** tab.

The times under "At first" are winter times in the timezone that Fleet was installed with. A machine without its own schedule uses the default. Fleet does not log in to the Fleet host, the machine that Fleet runs on. If a task never runs on a machine, its card on the **Schedules** tab says **Not on this machine**, and why. Where a check below reads a machine over SSH, Fleet reads the Fleet host from a file that it writes about itself every hour.

## The timezone

At the top of **Settings > General**, choose the timezone in which Fleet shows times, on all pages and in messages. You also enter times in it. Your choice is saved immediately, and it does not change when anything happens: no task, restart or billing period starts at a different moment.

Fleet keeps every schedule in UTC, which has no daylight saving time. So a schedule that you set to 08:00 in winter runs at 09:00 in summer, and its card then says 09:00. A cron expression is always in UTC.

The day can differ too: Monday at 22:00 in Chicago is already Tuesday in UTC. Fleet converts that for you. If the day of the month in UTC is one that not every month has, the schedule cannot be saved, and the form says so.

## Fleet's own backup

Fleet copies its database into a folder on the Fleet host and then deletes copies older than 14 days. If Pulse was installed with Fleet, it also requests a backup of Pulse, which stops Pulse for a few seconds. Nothing is copied to another machine, so save a copy elsewhere yourself.

The copies are listed in **Settings > Backups**.

**While it is off:** no copy is made at night, and old ones stay. An update of Fleet still makes one, and **Back up now** works.

**At first:** Daily, at 02:30.

Related: [Restoring a backup](updating-fleet.md#restoring-a-backup).

## Check for new Fleet versions

Fleet gets the list of its versions from GitHub and saves it with the release notes of each. It installs nothing, and your machines are not involved.

A newer version is announced on the dashboard and in **Settings > Updates**, where you install it.

**While it is off:** Fleet does not tell you about new versions, including ones that fix a security problem. **Check now** in **Settings > Updates** still works.

**At first:** Daily.

Related: [Updating Fleet and going back](updating-fleet.md).

## Read the Fleet host and look up rDNS names

This does four things. It reads the hardware, system and addresses of the Fleet host from a file that the Fleet host writes about itself every hour. It looks up the rDNS (reverse DNS) name of every machine's public addresses: the name set by the address's provider, which is shown next to the address and is what mail servers and logs elsewhere see. With an iplocate.io API key, it looks up at iplocate.io where each public address is, and which network and provider it belongs to, but never for a machine at home. And it tries SSH from outside on the machines whose public SSH Fleet closed, without logging in.

The names and networks are on a machine's **Addresses** tab. If SSH responds again, the dashboard shows a warning.

**While it is off:** the names and networks become outdated, but a new address is still looked up right away. The full setup check still reads the Fleet host, and the quick check still tries SSH from outside.

**At first:** Daily.

Related: [Closing public SSH](closing-public-ssh.md).

## Read the Proxmox nodes

Fleet logs in to every Proxmox node that is set up, over SSH, and reads its version, its storage and the list of its guests. It changes nothing on the node and never touches a guest.

The node's **Guests** tab shows the guests, and **Overview** the rest. Fleet does not list guests as machines.

**While it is off:** the list of guests stays as it was, with the time when it was read. The full setup check still brings it up to date, but much less often.

**At first:** Every 5 minutes.

Related: [VMs and containers on a Proxmox node](proxmox-guests.md).

## Read DNS records

Fleet asks Porkbun which domains its API key can see, and reads the records of those that Fleet manages. It changes nothing at Porkbun. Without the Porkbun API keys, it does nothing.

The **Domains** page shows the records and the machine that each one points to. If one of Fleet's records was changed at Porkbun, both values are shown, and you choose.

**While it is off:** you do not see what was changed at Porkbun. **Read now** on the **Domains** page still works, and changes that you make in Fleet still work.

**At first:** Every 15 minutes.

Related: [Moving a service](moving-a-service.md).

## Location database refresh

Fleet downloads the free DB-IP database, which says in which city an IP address is. The new file replaces the old one only when it can be read. Your addresses are looked up in this file on the Fleet host and are not sent to anyone.

Fleet uses it to suggest the location of a machine when iplocate.io returned no result. You always confirm it yourself. While GeoLite2 is in use, nothing is downloaded.

**While it is off:** the old file stays in use, and its results slowly become less accurate. A file that is missing or damaged is still downloaded within an hour.

**At first:** Monthly, on the 2nd, at 04:00.

## GeoLite2 database refresh

This runs only if you chose GeoLite2 as the fallback database in **Settings > Integrations**. Otherwise it does nothing. Fleet uses your license key to check whether MaxMind has a new version of its two databases, and downloads it. Fleet does not send your machines' addresses to MaxMind.

Fleet uses the databases for the location and the network of an address if iplocate.io returned no result.

**While it is off:** the databases become outdated. Their license allows 30 days, so Fleet then deletes them, whatever this schedule says, and uses DB-IP City Lite.

**At first:** Daily.

Related: [MaxMind GeoLite2](first-run-setup.md#maxmind-geolite2).

## Daily summary of findings

Fleet writes one message about what is open: the findings of the checks, except critical ones that you were notified about in the last day, machines whose checks have not worked for a day, and pending warnings. It reads only its own database. The task "Send notifications" then sends the message.

When nothing is open, no message comes. Without an address in **Settings > Notifications** nothing is written.

**While it is off:** warnings and notices reach you only when you open Fleet. Something new and critical is still sent at once, in a message of its own.

**At first:** Daily, at 08:00.

Related: [Fixing findings](fixing-findings-and-the-firewall.md).

## Send notifications

Fleet sends the messages that wait to the addresses in **Settings > Notifications**: a webhook, ntfy or Discord. Nothing is read from your machines. A message that could not be delivered is retried at increasing intervals and given up after 24 hours.

Something critical does not wait for this schedule. It is sent within a second or so.

**While it is off:** Fleet sends nothing, not even critical messages or the daily summary. Messages that are older than 24 hours when you turn it on again are no longer sent. Open findings stay on the pages.

**At first:** Every 30 seconds.

## Read Pulse

Fleet asks the Pulse that you connected which machines it sees, whether each is up, how busy it is, and how much it has sent and received. It asks only Pulse, and changes nothing there. TrueNAS systems in Pulse are read in the same way.

The status on the dashboard, the **Usage** tab, the traffic and the **Discovered** page come from it.

**While it is off:** the last numbers stay and are marked as outdated. The status then depends on what else monitors the machine, such as Tailscale. Traffic is added later, but what a machine counted before a restart is lost.

**At first:** Every 30 seconds.

## Read Tailscale

Fleet asks the Tailscale API for the devices of your tailnet: which are online, and when their keys expire. It changes nothing there. It needs the OAuth client from **Settings > Integrations**, with permission to read devices.

The status on the dashboard, the warnings about keys and the **Discovered** page depend on it. When a machine is back online, Fleet starts a full setup check of it.

**While it is off:** you are not warned about a key that is about to expire, and a machine that comes back is not checked before its next scheduled check.

**At first:** Every 5 minutes.

Related: [Getting started](first-run-setup.md#tailscale).

## Check network devices and home machines without Tailscale

Fleet checks whether each router or other network device, and each machine at home that is not on your tailnet, is on. It logs in to the home gateway over SSH, which sends a ping and tries the ports 443 and 80. A device with a public address is checked from the Fleet host. Fleet does not log in to the device itself.

Its page shows the result under **Network check**, and its status depends on it.

**While it is off:** the last result stays, and it is unknown whether these devices are on, unless Pulse or TrueNAS reports it.

**At first:** Every 5 minutes.

Related: [A router or another network device](network-devices.md).

## Look for open ports at home addresses

Fleet asks each home gateway over SSH for the public address of the home. Then it connects to more than 100 common ports of that address from the Fleet host, and does not log in anywhere. It does not save the address. It cannot do this for the home that Fleet itself is in.

Each port that responds is listed under **Open ports at home**, and is a finding on the gateway until you accept it. One that was open at the first check is a warning, and a later one is critical.

**While it is off:** Fleet does not tell you about a port that a router opens. Earlier findings stay.

**At first:** Daily.

Related: [Open ports at home](network-devices.md#open-ports-at-home).

## Read TrueNAS systems directly with an API key

Fleet asks each TrueNAS system whose API key you entered about its pools, disks, replications, alerts and updates. It uses the API of TrueNAS and only reads. Without such a key the task does nothing, and Pulse is the only source.

The **TrueNAS** tab of the system and its checks show the result.

**While it is off:** Fleet uses the data from Pulse. If Pulse does not read the system, the last result stays and is marked as outdated.

**At first:** Every 5 minutes.

Related: [A key in Fleet](truenas.md#extra-a-key-in-fleet).

## Uptime monitors

Fleet finds the monitors that are due and checks them: websites, ports and pings. The checks run from the Fleet host, and over SSH from the other machines that you chose as locations. Nothing is installed there. How often one monitor is checked is set in the monitor, not here.

The **Uptime** page shows the results. You get a message when something is down and when it works again.

**While it is off:** no monitor is checked and no outage is reported. The **Uptime** page says so.

**At first:** Every 30 seconds.

Related: [Uptime monitoring](uptime-monitoring.md).

## Heartbeat to the external service

Fleet sends a signal to the ping URL that you entered under **Heartbeat** in **Settings > Integrations**. The external service alerts you when the signals stop. Fleet's worker sends one only after it has written to the database and the web app has responded, so you are also alerted if the disk is full, the worker hangs or the web app is down. You are not alerted if Fleet works but you cannot reach it, for example because of Tailscale. Without a ping URL, this task does nothing.

If you change how often Fleet sends the signal, change the period at the external service too.

**While it is off:** the external service gets no signals and alerts you once. After that, no one tells you when Fleet is really down.

**At first:** Every minute.

Related: [The heartbeat](uptime-monitoring.md#the-heartbeat).

## Read Dokploy

Fleet uses the read-only key to read which servers, apps and databases Dokploy has. Once an hour it also reads where each of them runs and which domains it serves. It changes nothing in Dokploy. Without the Dokploy API keys it does nothing.

The **Services** page, the apps on the dashboard, and the names on the **Domains** page that do not point at their machine come from it. A server that Fleet does not know is listed on the **Discovered** page.

**While it is off:** the last list stays, and new apps and domains do not appear. Your apps are not touched, and **Prepare for Dokploy** on a machine's page still works.

**At first:** Every minute.

Related: [Dokploy](first-run-setup.md#dokploy).

## Count log errors

Fleet asks a log server how many errors each machine wrote in the last 24 hours, and the other log server if the first does not respond. Only numbers and times come back, never the lines themselves. Messages that you hid do not count. Two lines that Debian 13 writes again and again, and that are known to be harmless, are counted separately. Fleet does not log in to your machines. Without log servers it does nothing.

A machine's **Errors** tab and the dashboard show the numbers.

**While it is off:** the last numbers stay, with the time when they were counted. **Show the latest errors** on the **Errors** tab still reads the lines.

**At first:** Every 5 minutes.

Related: [Log servers](log-servers.md).

## Find machines that send no logs

Fleet asks each log server when the last line from each machine arrived. A machine counts as silent if nothing arrived for 15 minutes, so you hear about it up to 20 minutes after the last line. A machine that is off, or came back a short time ago, is left out. If a log server does not respond, only the other one decides. If none can tell, the check is unknown. Fleet also notes if a log server itself does not respond, fails again and again, or does not store new lines. Nothing is changed.

Each problem is a finding on its machine's **Checks** tab.

**While it is off:** Fleet does not tell you if logs stop arriving, and you may find out only when you need them. Earlier findings stay.

**At first:** Every 5 minutes.

Related: [What happens when a log server is down](log-servers.md#what-happens-when-a-log-server-is-down).

## Log space usage

Fleet asks each log server how much disk space its logs use, how much is free, and how many days of logs it has. It reads only these numbers, over your tailnet.

**Settings > Integrations** shows under **Log servers** how much space one day of logs uses, and whether the disk is large enough for 30 days. You also get one message about it, a week after you added the second log server.

**While it is off:** the numbers on the page become outdated, and Fleet does not notice that a disk fills up. A log server with a nearly full disk accepts no more logs, whatever this schedule says.

**At first:** Daily.

Related: [Log servers](log-servers.md).

## Full setup check

Fleet logs in to the machine over SSH and reads its whole state with a program that changes nothing: SSH, firewall, users, updates, programs, hardware and addresses. It also tries the public addresses from outside. The Fleet host is read from a file that it writes every hour. A TrueNAS system with a public address is only tried from outside.

Most findings on the **Checks** tab, and the tabs **Firewall**, **Updates** and **System**, come from it.

**While it is off:** changes on the machine are not noticed. A check still runs after each Fleet job that changes the machine, when it is back on your tailnet, and with **Check now**.

**At first:** Every 6 hours.

Related: [Fixing findings](fixing-findings-and-the-firewall.md).

## Quick check of public SSH and UFW

Between two full checks, Fleet checks only the two things that matter most: whether SSH can be reached from the internet, and whether the firewall is on. It reads these parts of the machine over SSH and tries its public addresses from outside. It changes nothing. On a machine that Fleet only monitors, the firewall is skipped unless you pressed **Check the firewall too**.

The same two findings on the **Checks** tab are brought up to date. A new one is critical and is sent at once.

**While it is off:** you find out about both only at the next full check, which can be hours later.

**At first:** Every hour.

Related: [Closing public SSH](closing-public-ssh.md).

## Automatic security updates

The machine installs security updates itself once a day, even while Fleet is stopped. Docker and Tailscale are excluded, and the machine does not restart. Fleet only writes the time and whether it is on, with a job over SSH after each change. Without a time of day, the system of the machine chooses it.

Fleet sets this on machines that it manages, but not on Proxmox nodes. On the Fleet host, the installer turned the updates on, and this schedule changes nothing there.

**While it is off:** security updates wait until you install them on the **Updates** page.

**At first:** Daily.

## Restart window

In this window Fleet restarts a machine when an update needs it, with a job over SSH. The window needs a day, a start and an end.

Fleet does not restart a machine that might not come back: after a full check that failed, or with an open finding about access to the machine. Of two machines with the same main role, one waits for the other. The Fleet host, Proxmox nodes and machines that Fleet only monitors are excluded. If a machine is not back after 15 minutes, you get a critical message.

**While it is off:** Fleet does not restart any machine automatically. You restart a machine on its **Updates** tab.

**At first:** off. Once it is on: Weekly, on Sunday, between 03:00 and 05:00.

## Kernel errors and read-only disks

Fleet reads over SSH what the machine's kernel has reported since the last check, and whether a disk can only be read. This finds errors of disks, filesystems and memory, heat, and restarts that Fleet did not start. Nothing is changed or repaired.

The **Hardware** tab and the findings on the **Checks** tab show it. A new critical finding is sent at once.

**While it is off:** Fleet does not notice errors that the kernel reports, or a disk that can no longer be written to. The daily hardware check still finds a disk that reports its own failure. **Check now** on the **Hardware** tab works.

**At first:** Every hour.

Related: [When hardware fails](failing-hardware.md).

## Hardware and filesystem health

Fleet reads over SSH what every disk says about itself (SMART), the result of its self-tests, and the state of RAID arrays and of ZFS and Btrfs pools. A sleeping disk is not woken. Nothing is changed or repaired.

The **Hardware** tab and the findings on the **Checks** tab show it. A virtual machine has little to read, because its provider manages the disks.

**While it is off:** a disk that wears out or an array that lost a disk is not noticed. **Check now** on the **Hardware** tab works.

**At first:** Daily.

Related: [When hardware fails](failing-hardware.md).

## Disk self-test, short

Fleet logs in over SSH and starts the short test that is built into the disks, one disk after the other. The disk tests itself and slows down a little. Your data is not changed. The daily hardware check reads the result.

Fleet starts no test on a machine that it only monitors, on the Fleet host, on a disk that is asleep or failing, or while an array is being rebuilt.

**While it is off:** errors in rarely read parts of a disk are found later. A test that is already running continues.

**At first:** Weekly.

Related: [Self-tests of disks](failing-hardware.md#self-tests-of-disks).

## Disk self-test, long

This is the same as the short test, but each disk reads its whole surface. That can take many hours for a large disk, so it goes on after the window. The window only says when Fleet may start it. It is not on the same night as the benchmark, which it would slow down.

The daily hardware check reads the result, which is on the **Hardware** tab.

**While it is off:** errors in rarely read parts of a disk are found later. A test that is already running continues.

**At first:** Monthly, on the 15th, between 01:00 and 05:00.

Related: [Self-tests of disks](failing-hardware.md#self-tests-of-disks).

## SFTP login check

For each SFTP storage whose login you entered, Fleet logs in, lists the folder and logs out. It writes nothing there. It also compares the fingerprint of the server before it sends the login.

The **Storage** tab and the status on the dashboard depend on it. After a refused login or a different fingerprint, Fleet stops all three SFTP tasks, because many providers block an address that fails too often. **Test again** starts them again.

**While it is off:** Fleet does not notice that the login stopped working, unless one of the other two tasks logs in.

**At first:** Every 5 minutes.

Related: [SFTP storage](sftp-storage.md).

## SFTP folder ages

Fleet logs in to the SFTP storage and looks for the newest file in each folder that you chose under **Watched folders**. It reads names, times and sizes, never the contents of a file, and changes nothing.

If no new file has arrived for one and a half times as long as you expect, that is a finding on the **Checks** tab, and your backups have probably stopped.

**While it is off:** Fleet does not tell you when backups stop arriving. Earlier findings stay.

**At first:** Every hour.

Related: [SFTP storage](sftp-storage.md).

## SFTP space used

Fleet logs in to the SFTP storage and asks how full it is. If the server does not report it, Fleet adds up the size of every file, for at most 5 minutes, but only if you entered the size of the storage. Nothing is changed.

The **Storage** tab shows the result. If the storage is fuller than the limit for disks in **Settings > Health limits**, that is a finding.

**While it is off:** the number stays as it was, and you are not warned when the storage gets full.

**At first:** Daily.

Related: [SFTP storage](sftp-storage.md).

## Benchmark

Fleet measures CPU, disk and network of each machine that it manages, one machine after the other, with a job over SSH. It installs the test programs when they are missing. A run loads the machine for about 5 minutes and uses traffic, up to the limit in **Settings > Benchmarks**. A machine that is busy is skipped.

The Fleet host is never measured, and a Proxmox node only after you turn it on there. The results are on the **Benchmarks** tab.

**While it is off:** no run starts automatically, not even after a setup. **Benchmark now** works.

**At first:** Monthly, on the 1st, between 02:00 and 05:00.

Related: [What a benchmark uses](choosing-what-to-buy.md#what-a-benchmark-of-fleet-uses).

## Read CPU steal time

On a rented virtual machine, the host can give CPU time to other customers while your machine needs it. This is called steal. Fleet logs in over SSH once a day, reads the counters of the kernel, and works out the average since the day before. It changes nothing. The Fleet host is excluded.

The **Benchmarks** tab shows it next to each run, so that you can see whether other customers caused a slow result.

**While it is off:** benchmarks show this value as unknown after two days. Everything else works.

**At first:** Daily.
