## What changed

- **Pulse is in the backup,** when it is installed with `install.sh --pulse`. Each night and with **Back up now**, Fleet's own machine also makes a backup of the history, settings
  and secrets of Pulse. **Pulse is stopped for some seconds each time,** and measurements of that time are missing.
  **Settings > Backups** lists the backups. `sudo fleet restore <file>` goes back to one.
- **Whoever has a backup of Pulse has the secrets of Pulse,** and its password and tokens. The backups are not encrypted. Only root can
  read them, in `/var/lib/fleet/pulse-backups`. Protect every copy that you make as you would a password.
- **They are on the same disk as Pulse,** so they do not help when the disk or the machine is lost. Copy them to another place yourself.
- **Benchmarks.** Once a month, on the 1st between 02:00 and 05:00, Fleet measures CPU, disk and network of each machine that it manages, one after the other. **Benchmark now** is on the tab Benchmarks.
  Earlier results stay, also those of a retired machine. Two slow runs a week or more apart give a warning. It installs `fio` and `iperf3` on the machine, without a server.
- **The network test uses traffic:** at most 10 GB for each machine and run, or 1% of its allowance when that is less. It runs only where the allowance is entered or the traffic is free, and not at home, until you turn it on.
  The limit is in **Settings > Benchmarks**. To stop the monthly run, turn off **Benchmark** in **Settings > Schedules**.

## To do by hand

- **Let jobs that wait in the queue end before you update.** A login that waits with such a job is lost during the update. The
  job then fails and says that it needs the login. Press **Run again** and enter it once more.
