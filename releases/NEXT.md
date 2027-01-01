## What changed

- **Uptime.** The page **Uptime** checks your websites, ports and machines every minute, from Fleet's own machine and from others that you choose. Nothing is installed on them. You get one message when something is down and one when it works again.
- **Fleet can tell you when it is down itself,** through a free check at an outside service. Enter its address in **Settings > Integrations** under **Heartbeat**. The guide "Uptime monitoring" has the steps.
- **Updating several machines stops** when a monitor of a machine that was updated stays down.
- **Pulse is in the backup,** when it is installed with `install.sh --pulse`. Each night and with **Back up now**, Fleet's own machine also makes a backup of the history, settings
  and secrets of Pulse. **Pulse is stopped for some seconds each time,** and measurements of that time are missing.
  **Settings > Backups** lists the backups. `sudo fleet restore <file>` goes back to one.
- **Whoever has a backup of Pulse has the secrets of Pulse,** and its password and tokens. The backups are not encrypted. Only root can
  read them, in `/var/lib/fleet/pulse-backups`. Protect every copy that you make as you would a password.
- **They are on the same disk as Pulse,** so they do not help when the disk or the machine is lost. Copy them to another place yourself.

## To do by hand

- **Let jobs that wait in the queue end before you update.** A login that waits with such a job is lost during the update. The
  job then fails and says that it needs the login. Press **Run again** and enter it once more.
