## What changed

- **Services.** A new page, and a tab on each machine, list what runs on your machines: the services of Dokploy with whether their containers really run, the apps of TrueNAS, and containers that Dokploy does not manage. The dashboard
  counts them. Fleet needs the read-only key of Dokploy for it. An app that Dokploy could not deploy is a warning of its machine.
- **Uptime.** The page **Uptime** checks your websites, ports and machines every minute, from Fleet's own machine and from others that you choose. Nothing is installed on them. You get one message when something is down and one when it works again.
- **Fleet can tell you when it is down itself,** through a free check at an outside service. Enter its address in **Settings > Integrations** under **Heartbeat**. The guide "Uptime monitoring" has the steps.
- **Updating several machines stops** when a monitor of a machine that was updated stays down.
- **Pulse is in the backup,** when it is installed with `install.sh --pulse`. Each night and with **Back up now**, Fleet's own machine also makes a backup of the history, settings
  and secrets of Pulse. **Pulse is stopped for some seconds each time,** and measurements of that time are missing.
  **Settings > Backups** lists the backups. `sudo fleet restore <file>` goes back to one.
- **Whoever has a backup of Pulse has the secrets of Pulse,** and its password and tokens. The backups are not encrypted. Only root can
  read them, in `/var/lib/fleet/pulse-backups`. Protect every copy that you make as you would a password.
- **They are on the same disk as Pulse,** so they do not help when the disk or the machine is lost. Copy them to another place yourself.
- **The health of the hardware** has a tab on each server: disks, RAID, ZFS and Btrfs, errors that the kernel reports, disks that became read-only, memory, heat and restarts that Fleet did not start. For a machine at a provider it has a message
  that you can copy into a ticket. Fleet reads, and never repairs. The guide "When hardware fails" says what to do.
- **Fleet starts self-tests of the disks,** a short one each week and a long one on the 15th of the month, on machines that it manages and only on disks that can do it. They run inside the disk and slow it down a little. Switch them off in the tab Schedules.

- **SFTP storage is watched.** Enter its login on the new tab **Storage** of the machine, and compare the fingerprint. Fleet then tells you when the login is refused,
  the fingerprint changes, the storage gets full, or no new backup arrives in a folder that you chose. It never changes a file there. A login that can only read is best.
- **A change of the firewall no longer opens SSH by accident.** UFW loads its files with most changes, also a line that somebody put there by hand. On a machine whose public SSH is closed, Fleet now refuses such a change, or shows no
  command for it, and names the line. The installer, a new setup and a repair of the settings of SSH stop in the same way. When SSH opens all the same, the job takes the change back at once.
  Fleet tries the files in a place of their own first, so it also finds lines that look harmless. When it cannot tell what a file does, as with a script of your own in `/etc/ufw/before.init`, it refuses and says what to run.
- **Fleet looks again right before it restarts a machine,** and does not restart it when that would open SSH.
- **Updates of packages no longer open SSH.** A package such as `openssh-server` can make UFW load its files, also at night. On a machine whose public SSH is closed, Fleet now looks first. When a line in the files would open SSH, the update is installed and UFW loads nothing. The output of the job and the journal of the machine name the line.
- **`sudo fleet-rollback load` keeps SSH closed while it loads** a script of your own, and says who else is let in, such as a private network.
- **Two new warnings in the checks:** a machine whose public SSH is closed has no protection against an update that opens it, and an installation of packages was cut off, which can stop the nightly updates without a message.
- **Fleet can judge public SSH on its own machine again.** The checks "Public SSH is closed" and "No new program listens on a public address" were "Unknown" there, because its audit could not try the files of UFW.
- **An undo says when it leaves SSH open.** Before, it only said that the settings were back.
- **`install.sh` no longer says "Done" when the address of Fleet does not answer,** and names the cause.
- **Benchmarks.** Once a month, on the 1st between 02:00 and 05:00, Fleet measures CPU, disk and network of each machine that it manages, one after the other. **Benchmark now** is on the tab Benchmarks.
  Earlier results stay, also those of a retired machine. Two slow runs a week or more apart give a warning. Disk tests that take less than 2 seconds are shown and not judged. It installs `fio` and `iperf3` on the machine, without a server.
- **The network test uses traffic:** at most 10 GB for each machine and run, or 1% of its allowance when that is less. It runs only where the allowance is entered or the traffic is free, and not at home, until you turn it on.
  The limit is in **Settings > Benchmarks**. To stop the monthly run, turn off **Benchmark** in **Settings > Schedules**.
- **Errors in logs.** With log servers, the dashboard shows the errors of each machine in the last 24 hours, and the new tab **Errors** the latest ones, each message once with its count. An error is what the app itself calls one, not what it writes to its error stream.
  You can hide a message. Fleet warns when the logs of a machine stop arriving. **Lines of logs can hold passwords:** Fleet reads them only when you ask and keeps them for an hour.
- **A finding no longer ends because its evidence is gone.** When UFW, Docker, or what reads the packages disappears from a machine, open findings about it stay and the check is "unknown". Before, they vanished.
  If you removed it yourself, press **This is expected**.
- **Dokploy is connected.** Enter two keys of Dokploy in **Settings > Integrations**. A setup then also prepares the machine for Dokploy, and **Prepare for Dokploy** on the page of a machine does it later. When Dokploy is down, the setup still closes public SSH, and both pages say what is missing. Ports 80 and 443 stay closed
  from outside on machines without the role Applications or Proxy.
- **Fleet suggests records and monitors** for the domains of your apps in Dokploy, and the check before a move says whether Dokploy has the domain on the new machine. Nothing is made without your click.
- **Logs of all machines in one place.** Fleet installs up to two log servers on machines with the role Logs, and every machine sends its logs to both. When one is away, each
  machine keeps the lines and sends them later. They are kept for 30 days or until the disk is 70% full. The guide "Log servers" has the steps, and **Settings > Integrations** the buttons.
  A page to read and search them comes later.
- **TrueNAS sends its logs too.** The setup with a temporary key adds both log servers in TrueNAS and turns on its audit logs, after you approved it. Servers that you entered there stay. It needs TrueNAS 25.10. Run the setup again for a system that
  you set up before. The logs of its apps stay in TrueNAS.
- **Fleet warns when logs were lost,** because a log server was away for too long, a program wrote too much at once, the disk was full or the clock of the machine was wrong.

- **A bell in the title bar opens your notifications:** what Fleet told you, and the short messages that this page has shown. Mark them as read, or dismiss them. A finding that is still open stays, with **Open the machine** and **Fix it**,
  which shows first what it would change. Errors now stay on the screen for 10 seconds.
- **Pages notice the end of a job** that was started on another page. Before, the form "Point a name" could still show the machine from before a move.
  A form that was open while a job changed its record is not saved, and says so. When the record was deleted, what you had entered stays on the screen.
- **A page says when Fleet does not let you in any more,** such as after your login was removed from the list.
- **All pages of Settings work in the same way.** Nothing is saved before you press **Save**, which is grey until something differs from what is saved. **Settings > Checks** saved as soon as you chose a machine. A form that was open while the
  same setting was saved on another page is not saved, and says so. "Settings" above the title is no link any more, because it led to a page that does not exist.
- **Fleet can say who hosts a machine.** Enter a free API key of iplocate.io in **Settings > Integrations** under **Location lookup**. The tab **Addresses** then shows the network and the hosting provider of each public address, and Fleet suggests the provider when you add a
  machine. Fleet then sends the public addresses of your machines to iplocate.io, once a day and never those of machines at home. Without a key everything works as before, and no address leaves the machine.
- **You can choose the database that answers when iplocate.io does not.** DB-IP City Lite stays the default and needs no key. GeoLite2 of MaxMind needs a free account. Fleet renews it as its licence asks, and uses DB-IP when that fails.
- **The first-run setup has one more part,** the location lookup. It is optional: press **Skip** in **Settings > Setup** if the dashboard says that the setup is not finished.
- **You can choose in which timezone Fleet shows times,** at the top of **Settings > Schedules**. The list has the United States first and the offset of each timezone. It is saved as soon as you choose, and moves no run. Until you choose one, it is the one of the installation.
- **You can see and edit the addresses for notifications** in **Settings > Notifications**. Before, they were hidden after you saved them. **Save** no longer sends a test message: press **Send a test message** afterwards.
- **Each schedule says in its title whether it is on,** on **Settings > Schedules** and on the tab Schedules of a machine. One that is off still shows when it would run.
- **An icon beside each schedule opens what the task does,** what it reads or changes, and what happens while it is off. It is the new guide "Scheduled tasks".
- **Schedules are kept in UTC.** You still see and enter them in your timezone. Summer time now moves the time that a card shows by an hour: 08:00 in winter is 09:00 in summer. A cron expression is in UTC. Your schedules are converted once, and
  an event names each one that has no exact form in UTC. The first schedules are at their times of winter.
- **A schedule can be on the last day of the month.**
- **Where Fleet names one of its pages, the name is a link,** such as in "Pulse is not set up. See Settings > Integrations". This also works in messages, in the output of a job, for the tabs of a machine, and for the pages of Settings in the guides.

## To do by hand

- **Run `install.sh` again on the machine that Fleet runs on** before you connect Dokploy. Fleet learns from it where Dokploy is.
- **Set up each machine whose public SSH is closed once more,** or run `install.sh` again on the machine that Fleet runs on. Until then the nightly updates there can still load a line that waits in the files of UFW.
- **Press Bring it to the machine** on the tab Updates of each machine that installs its updates at a set time. Until then it does so at the old time, and the tab says so.
- **Set up each machine whose public SSH is closed once more,** or run `install.sh` again on the machine that Fleet runs on. Until then the nightly updates there can still load a line that waits in the files of UFW. The check "Updates of packages cannot open SSH" names these machines.
- **Let jobs that wait in the queue end before you update.** A login that waits with such a job is lost during the update. The
  job then fails and says that it needs the login. Press **Run again** and enter it once more.
- **Run `install.sh` again on the machine that Fleet runs on,** or its tab Hardware stays empty. Its `fleet-audit` has to be the new one.
- **For the logs of the machine that Fleet runs on,** run `install.sh --logs` from your workstation once both log servers are installed. Settings > Integrations shows the command.
- **Run the setup of each machine with containers again before you install log servers,** so that containers cannot reach them. For a machine that Fleet set up, open its last setup on the tab **Jobs** and press **Run again**.
  When that setup had not ended well, this repeats only what was missing: press **Run again** once more after it ended. For the machine that Fleet runs on, and for one that you set up with `install.sh`, run `install.sh` again.
