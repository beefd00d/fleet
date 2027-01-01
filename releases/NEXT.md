## What changed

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
  command for it, and names the line. The installer and a new setup stop in the same way. When SSH opens all the same, the job takes the change back at once.

## To do by hand

- **Let jobs that wait in the queue end before you update.** A login that waits with such a job is lost during the update. The
  job then fails and says that it needs the login. Press **Run again** and enter it once more.
- **Run `install.sh` again on the machine that Fleet runs on,** or its tab Hardware stays empty. Its `fleet-audit` has to be the new one.
