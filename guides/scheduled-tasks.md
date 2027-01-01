---
title: Scheduled tasks
version: 1.4.0
created: 2027-01-01 14:33 CST
modified: 2027-01-01 17:12 CST
tested:
tested_versions:
---

**Your part:** nothing. Every task has a schedule from the start, and all but the restart window are on. Change it in **Settings > Schedules**, or for one machine on its tab **Schedules**.

The times under "At first" are those of winter in the timezone that Fleet was installed with. A machine without a schedule of its own follows the default. "Fleet's own machine" is the one that Fleet runs on. Fleet does not log in to it. Where a check below reads a machine over SSH, Fleet takes a file that its own machine writes about itself every hour.

## The timezone

Choose at the top of **Settings > Schedules** in which timezone Fleet shows times. You also enter times in it. It is saved as soon as you choose it, and it moves nothing: no task, no restart and no billing period starts at another moment.

Fleet keeps every schedule in UTC, which has no summer time. So a schedule that you set to 08:00 in winter runs at 09:00 in summer, and its card then says 09:00. A cron expression is always in UTC.

The day can differ too: Monday at 22:00 in Chicago is already Tuesday in UTC. Fleet converts that for you. A day of the month that not every month has in UTC cannot be saved, and the form says so.

## Fleet's own backup

Fleet copies its database into a folder on its own machine and then deletes copies that are older than 14 days. When Pulse was installed with Fleet, it also asks for a backup of Pulse, which stops Pulse for some seconds. Nothing is copied to another machine, so save a copy elsewhere yourself.

The copies are listed in **Settings > Backups**.

**While it is off:** no copy is made at night, and old ones stay. An update of Fleet still makes one, and **Back up now** works.

**At first:** Daily, at 02:30.

Related: [Restoring a backup](updating-fleet.md#restoring-a-backup).

## Check for new Fleet versions

Fleet asks GitHub for the list of its versions and saves the answer with the notes of each. It installs nothing, and your machines are not involved.

A newer version is announced on the dashboard and in **Settings > Updates**, where you install it.

**While it is off:** you do not hear of new versions, also not of those that close a security hole. **Check now** in **Settings > Updates** still asks at once.

**At first:** Daily.

Related: [Updating Fleet and going back](updating-fleet.md).

## Read the central machine and look up the names of addresses

This does four things. It takes the hardware, system and addresses of Fleet's own machine from a file that this machine writes about itself every hour. It looks up the rDNS (reverse DNS) name of each public address of all machines: the name that the provider of the address has set for it, which is shown beside the address and is what mail servers and logs elsewhere see. With a key of iplocate.io, it asks that service where each public address is, and which network and provider it belongs to, but never about a machine at home. And it tries SSH from outside on the machines whose public SSH Fleet closed, without logging in.

The names and networks are on the tab **Addresses** of a machine. When SSH answers again, the dashboard warns.

**While it is off:** the names and networks get old, but a new address is still looked up at once. The full setup check still reads Fleet's own machine, and the quick check still tries SSH from outside.

**At first:** Daily.

Related: [Closing public SSH](closing-public-ssh.md).

## Read the Proxmox nodes

Fleet logs in to every Proxmox node that is set up, over SSH, and reads its version, its storage and the list of its guests. It changes nothing on the node and never touches a guest.

The tab **Guests** of the node shows the guests, and **Overview** the rest. Fleet does not list guests as machines.

**While it is off:** the list of guests stays as it was, with the time when it was read. The full setup check still brings it up to date, but much less often.

**At first:** Every 5 minutes.

Related: [VMs and containers on a Proxmox node](proxmox-guests.md).

## Read DNS records

Fleet asks Porkbun which domains its key can see, and reads the records of those that Fleet manages. It changes nothing at Porkbun. Without the keys of Porkbun it does nothing.

The page **Domains** shows the records and the machine that each one points at. A record of Fleet that somebody changed at Porkbun is shown with both values, and you choose.

**While it is off:** you do not see what was changed at Porkbun. **Read now** on the page **Domains** still reads at once, and changes that you make in Fleet still work.

**At first:** Every 15 minutes.

Related: [Moving a service](moving-a-service.md).

## Location database refresh

Fleet downloads the free database of DB-IP, which says in which city an IP address is. The new file replaces the old one only when it can be read. Your addresses are looked up in this file on Fleet's own machine and are sent to nobody.

Fleet uses it to suggest the location of a machine when iplocate.io did not answer. You always confirm it yourself. While GeoLite2 is in use, nothing is downloaded.

**While it is off:** the old file stays in use, and its answers slowly become less exact. A file that is missing or damaged is still downloaded within an hour.

**At first:** Monthly, on the 2nd, at 04:00.

## Look for new GeoLite2 databases of MaxMind

Only when you chose GeoLite2 as the fallback database in **Settings > Integrations**. Otherwise this does nothing. Fleet asks MaxMind, with your licence key, whether a new version of its two databases is there, and downloads it. MaxMind receives none of your addresses.

Fleet uses it for the location and the network of an address that iplocate.io did not answer for.

**While it is off:** the databases get old. Their licence allows 30 days, so Fleet then deletes them, whatever this schedule says, and uses DB-IP City Lite.

**At first:** Daily.

Related: [MaxMind GeoLite2](first-run-setup.md#maxmind-geolite2).

## Daily summary of findings

Fleet writes one message about what is open: the findings of the checks, without a critical one that you were told about in the last day, machines whose checks have not worked for a day, and warnings that wait. It reads only its own database. The task "Send notifications" then sends the message.

When nothing is open, no message comes. Without an address in **Settings > Notifications** nothing is written.

**While it is off:** warnings and notices reach you only when you open Fleet. Something new and critical is still sent at once, in a message of its own.

**At first:** Daily, at 08:00.

Related: [Fixing findings](fixing-findings-and-the-firewall.md).

## Send notifications

Fleet sends the messages that wait to the addresses in **Settings > Notifications**: a webhook, ntfy or Discord. Nothing is read from your machines. A message that could not be delivered is tried again with longer and longer pauses, and given up after 24 hours.

Something critical does not wait for this schedule. It is sent within a second or so.

**While it is off:** Fleet sends nothing, also no critical message and no daily summary. Messages that are older than 24 hours when you turn it on again are not sent any more. Open findings stay on the pages.

**At first:** Every 30 seconds.

## Read Pulse

Fleet asks the Pulse that you connected which machines it sees, whether each is up, how busy it is, and how much it has sent and received. It asks only Pulse, and changes nothing there. TrueNAS systems in Pulse are read in the same way.

The status on the dashboard, the tab **Usage**, the traffic and the page **Discovered** come from it.

**While it is off:** the last numbers stay and are marked as old. The status then depends on what else watches the machine, such as Tailscale. Traffic is added later, but what a machine counted before a restart is lost.

**At first:** Every 30 seconds.

## Read Tailscale

Fleet asks the Tailscale API for the devices of your tailnet: which are online, and when their keys expire. It changes nothing there. It needs the client from **Settings > Integrations**, with the right to read devices.

The status on the dashboard, the warnings about keys and the page **Discovered** depend on it. When a machine is back online, Fleet starts a full setup check of it.

**While it is off:** nobody notices a key that is about to expire, and a machine that comes back is not checked before its next turn.

**At first:** Every 5 minutes.

Related: [First-run setup](first-run-setup.md#tailscale).

## Ask network devices and home machines without Tailscale

Fleet asks each router or other network device, and each machine at home that is not on your tailnet, whether it is on. It logs in to the home gateway over SSH, which sends a ping and tries the ports 443 and 80. A device with a public address is asked from Fleet's own machine. Nobody logs in to the device itself.

Its page shows the answer under **Network check**, and its status depends on it.

**While it is off:** the last answer stays, and nobody knows whether these devices are on, unless Pulse or TrueNAS says it.

**At first:** Every 5 minutes.

Related: [A router or another network device](network-devices.md).

## Look for open ports at home addresses

Fleet asks each home gateway over SSH for the public address of the home. Then it connects to more than 100 usual ports of that address from its own machine, and logs in nowhere. It does not save the address. It cannot do this for the home that Fleet itself is in.

Each port that answers is under **Open ports at home**, and is a finding of the gateway until you accept it. One that was open at the first look is a warning, and a later one is critical.

**While it is off:** you do not hear of a port that a router opens. Findings from before stay.

**At first:** Daily.

Related: [Open ports at home](network-devices.md#open-ports-at-home).

## Ask TrueNAS systems with a key directly

Fleet asks each TrueNAS system whose API key you entered about its pools, disks, replications, alerts and updates. It uses the API of TrueNAS and only reads. Without such a key the task does nothing, and Pulse is the only source.

The tab **TrueNAS** of the system and its checks show the result.

**While it is off:** Fleet takes what Pulse says. When Pulse does not read the system, the last answer stays and is marked as old.

**At first:** Every 5 minutes.

Related: [A key in Fleet](truenas.md#extra-a-key-in-fleet).

## Uptime monitors

Fleet looks which of your monitors are due and checks them: websites, ports and pings. The checks start from Fleet's own machine, and over SSH from the other machines that you chose as places. Nothing is installed there. How often one monitor is checked is set in the monitor, not here.

The page **Uptime** shows the results. You get a message when something is down and when it works again.

**While it is off:** no monitor is checked and no outage is reported. The page **Uptime** says so.

**At first:** Every 30 seconds.

Related: [Uptime monitoring](uptime-monitoring.md).

## Heartbeat to the outside service

Fleet calls the address that you entered under **Heartbeat** in **Settings > Integrations**. The outside service raises the alarm when the calls stop. Fleet calls only after it has written to its database, so a full disk or a Fleet that hangs is noticed too. Without an address it does nothing.

When you change how often Fleet calls, change the period at the outside service too.

**While it is off:** the outside service takes Fleet for down. After that alarm, nobody tells you when Fleet is really down.

**At first:** Every minute.

Related: [The heartbeat](uptime-monitoring.md#the-heartbeat).

## Read Dokploy

Fleet asks Dokploy with the read-only key which servers, apps and databases it has, and once an hour for each of them where it runs and which domains it serves. It changes nothing there. Without the keys of Dokploy it does nothing.

The page **Services**, the apps on the dashboard, and the names on the page **Domains** that do not lead to their machine come from it. A server that Fleet does not know waits on the page **Discovered**.

**While it is off:** the last list stays, and new apps and domains do not show. Your apps are not touched, and **Prepare for Dokploy** on the page of a machine still works.

**At first:** Every minute.

Related: [Dokploy](first-run-setup.md#dokploy).

## Count the errors in the logs

Fleet asks a log server how many errors each machine wrote in the last 24 hours, and the other one when the first does not answer. Only numbers and times come back, never the lines themselves. Messages that you hid do not count. Fleet does not log in to your machines. Without log servers it does nothing.

The tab **Errors** of a machine and the dashboard show the numbers.

**While it is off:** the last numbers stay, with the time when they were counted. **Show the latest errors** on the tab **Errors** still reads the lines.

**At first:** Every 5 minutes.

Related: [Log servers](log-servers.md).

## Look for machines that send no logs

Fleet asks each log server when the last line of each machine arrived. A machine is silent when nothing came for 15 minutes. One that is off or came back a short time ago is left out. Fleet also notes when a log server itself does not answer. Nothing is changed.

Each is a finding on the tab **Checks** of its machine.

**While it is off:** you do not hear when logs stop arriving, and can find out only when you need them. Findings from before stay.

**At first:** Every 5 minutes.

Related: [What happens when a log server is away](log-servers.md#what-happens-when-a-log-server-is-away).

## Read how much space the logs use

Fleet asks each log server how much disk its logs use, how much is free, and for how many days it has logs. It reads only these numbers, over your tailnet.

**Settings > Integrations** says under **Log servers** how much one day of logs uses, and whether the disk is large enough for 30 days. You also get one message about it, a week after you added the second log server.

**While it is off:** what the page says gets old, and Fleet does not see that a disk gets full. A log server with a nearly full disk takes no more logs, whatever this schedule says.

**At first:** Daily.

Related: [Log servers](log-servers.md).

## Full setup check

Fleet logs in to the machine over SSH and reads its whole state with a program that changes nothing: SSH, firewall, users, updates, programs, hardware and addresses. It also tries the public addresses from outside. Its own machine is read from a file that this machine writes every hour. A TrueNAS system with a public address is only tried from outside.

Most findings on the tab **Checks**, and the tabs **Firewall**, **Updates** and **System**, come from it.

**While it is off:** changes on the machine are not noticed. A check still runs after each job of Fleet that changes the machine, when it is back on your tailnet, and with **Check now**.

**At first:** Every 6 hours.

Related: [Fixing findings](fixing-findings-and-the-firewall.md).

## Quick check of public SSH and UFW

Between two full checks, Fleet looks only at the two things that matter most: whether SSH can be reached from the internet, and whether the firewall is on. It reads these parts of the machine over SSH and tries its public addresses from outside. It changes nothing. The firewall of a machine that Fleet only watches is left out, unless you asked for it.

The same two findings on the tab **Checks** are brought up to date. A new one is critical and is sent at once.

**While it is off:** you hear of both with the next full check, which can be hours later.

**At first:** Every hour.

Related: [Closing public SSH](closing-public-ssh.md).

## Automatic security updates

The machine installs security updates by itself once a day, also while Fleet is stopped. Docker and Tailscale are left out, and the machine does not restart. Fleet only writes the time and whether it is on, with a job over SSH after each change. Without a time of day, the system of the machine chooses it.

Fleet sets this on machines that it manages, but not on Proxmox nodes. On Fleet's own machine the installer turned the updates on, and this schedule changes nothing there.

**While it is off:** security updates wait until you install them on the page **Updates**.

**At first:** Daily.

## Restart window

In this window Fleet restarts a machine when an update needs it, with a job over SSH. The window needs a day, a beginning and an end.

Fleet does not restart a machine that might not come back: after a full check that failed, or with an open finding about the way in. Of two machines with the same main role, one waits for the other. Fleet's own machine, Proxmox nodes and machines that Fleet only watches are left out. When one is not back after 15 minutes, you get a critical message.

**While it is off:** no machine restarts by itself. You restart it on its tab **Updates**.

**At first:** off. Once it is on: Weekly, on Sunday, between 03:00 and 05:00.

## Kernel errors and read-only disks

Fleet reads over SSH what the kernel of the machine has reported since the last look, and whether a disk can only be read. This finds errors of disks, filesystems and memory, heat, and restarts that Fleet did not start. Nothing is changed or repaired.

The tab **Hardware** and the findings on the tab **Checks** show it. A new critical finding is sent at once.

**While it is off:** Fleet does not notice errors that the kernel reports, or a disk that cannot be written to any more. The daily check of the hardware still finds a disk that says itself that it fails. **Check now** on the tab **Hardware** works.

**At first:** Every hour.

Related: [When hardware fails](failing-hardware.md).

## Hardware and filesystem health

Fleet reads over SSH what every disk says about itself (SMART), the result of its self-tests, and the state of RAID arrays and of ZFS and Btrfs pools. A disk that sleeps is not woken. Nothing is changed or repaired.

The tab **Hardware** and the findings on the tab **Checks** show it. A virtual machine has little to read, because its provider manages the disks.

**While it is off:** a disk that wears out or an array that lost a disk is not noticed. **Check now** on the tab **Hardware** works.

**At first:** Daily.

Related: [When hardware fails](failing-hardware.md).

## Disk self-test, short

Fleet logs in over SSH and starts the short test that is built into the disks, one disk after the other. The disk tests itself and slows down a little. Your data is not changed. The daily check of the hardware reads the result.

Fleet starts no test on a machine that it only watches, on its own machine, on a disk that sleeps or is failing, or while an array is being rebuilt.

**While it is off:** faults in parts of a disk that nobody reads are found later. A test that runs goes on.

**At first:** Weekly.

Related: [Self-tests of disks](failing-hardware.md#self-tests-of-disks).

## Disk self-test, long

This is the same as the short test, but each disk reads its whole surface. That can take many hours for a large disk, so it goes on after the window. The window only says when Fleet may start it. It is not in the night of the benchmark, which it would slow down.

The daily check of the hardware reads the result, which is on the tab **Hardware**.

**While it is off:** faults in parts of a disk that nobody reads are found later. A test that runs goes on.

**At first:** Monthly, on the 15th, between 01:00 and 05:00.

Related: [Self-tests of disks](failing-hardware.md#self-tests-of-disks).

## SFTP login check

For each SFTP storage whose login you entered, Fleet logs in, lists the folder and logs out. It writes nothing there. It also compares the fingerprint of the server before it sends the login.

The tab **Storage** and the status on the dashboard depend on it. After a refused login or another fingerprint, Fleet stops all three SFTP tasks, because many providers block an address that fails too often. **Test again** starts them again.

**While it is off:** Fleet does not notice that the login stopped working, unless one of the other two tasks logs in.

**At first:** Every 5 minutes.

Related: [SFTP storage](sftp-storage.md).

## SFTP folder ages

Fleet logs in to the SFTP storage and looks for the newest file in each folder that you chose under **Watched folders**. It reads names, times and sizes, never what is in a file, and changes nothing.

When no new file came for one and a half times as long as you expect, that is a finding on the tab **Checks**, and your backups have probably stopped.

**While it is off:** you do not hear when backups stop arriving. Findings from before stay.

**At first:** Every hour.

Related: [SFTP storage](sftp-storage.md).

## SFTP space used

Fleet logs in to the SFTP storage and asks how full it is. A server that does not say it is added up file by file, for at most 5 minutes, but only when you entered its size. Nothing is changed.

The tab **Storage** shows the result. When the storage is fuller than the limit for disks in **Settings > Health**, that is a finding.

**While it is off:** the number stays as it was, and you are not warned when the storage gets full.

**At first:** Daily.

Related: [SFTP storage](sftp-storage.md).

## Benchmark

Fleet measures CPU, disk and network of each machine that it manages, one machine after the other, with a job over SSH. It installs the test programs when they are missing. A run loads the machine for about 5 minutes and uses traffic, up to the limit in **Settings > Benchmarks**. A machine that is busy is skipped.

Fleet's own machine is never measured, and a Proxmox node only after you turn it on there. The results are on the tab **Benchmarks**.

**While it is off:** no run starts by itself, also not after a setup. **Benchmark now** works.

**At first:** Monthly, on the 1st, between 02:00 and 05:00.

Related: [What a benchmark uses](choosing-what-to-buy.md#what-a-benchmark-of-fleet-uses).

## Read how much CPU time others take

On a rented virtual machine, the host can give CPU time to other customers while your machine wants it. This is called steal. Fleet logs in over SSH once a day, reads the counters of the kernel, and works out the average since the day before. It changes nothing. Fleet's own machine is left out.

The tab **Benchmarks** shows it beside each run, so that you see whether a slow result comes from the neighbours.

**While it is off:** benchmarks show this value as unknown after two days. Everything else works.

**At first:** Daily.
