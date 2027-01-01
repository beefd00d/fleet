## What changed

- **Pulse is in the backup,** when it is installed with `install.sh --pulse`. Each night and with **Back up now**, Fleet's own machine also makes a backup of the history, settings
  and secrets of Pulse. **Pulse is stopped for some seconds each time,** and measurements of that time are missing.
  **Settings > Backups** lists the backups. `sudo fleet restore <file>` goes back to one.
- **Whoever has a backup of Pulse has the secrets of Pulse,** and its password and tokens. The backups are not encrypted. Only root can
  read them, in `/var/lib/fleet/pulse-backups`. Protect every copy that you make as you would a password.
- **They are on the same disk as Pulse,** so they do not help when the disk or the machine is lost. Copy them to another place yourself.

- **SFTP storage is watched.** Enter its login on the new tab **Storage** of the machine, and compare the fingerprint. Fleet then tells you when the login is refused,
  the fingerprint changes, the storage gets full, or no new backup arrives in a folder that you chose. It never changes a file there. A login that can only read is best.

## To do by hand

- **Let jobs that wait in the queue end before you update.** A login that waits with such a job is lost during the update. The
  job then fails and says that it needs the login. Press **Run again** and enter it once more.
