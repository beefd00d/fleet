# Fleet: Known issues

| | |
|---|---|
| Version | 0.5.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 17:39 CST |

Found by break-testing the installer and the SSH roles. None of these locks anyone out in a tested case.

| # | Issue | Effect | Way around |
|---|---|---|---|
| 2 | The login proof in the `sshd` role does not see `Match Address` blocks | A block that refuses the owner's address, or opens root for one, goes unnoticed. Found by reading, not reproduced | Do not use `Match Address` on Fleet machines |
| 3 | When a changed `00-fleet.conf` fails its checks, the file is removed, not put back to the earlier version | Until the next good run, the next restart of SSH would load the image's defaults. Found by reading. Inside lockdown the undo puts the earlier file back | Run the role again after fixing the cause |
| 4 | `--name`, `--roles` and `--domain` on a second run are ignored without a warning | The earlier answers stay | Edit `/etc/fleet/bootstrap.yml` on the machine |
| 5 | With broken DNS or a broken package mirror the installer fails with an empty reason, after up to 20 minutes | Slow, unclear failure | Read the log named in the message |
| 6 | A provider's `manage_etc_hosts: true` wins over Fleet's cloud-init file | `/etc/hosts` is rewritten after `cloud-init clean`. No harm seen at an ordinary restart | None needed so far |
| 7 | Killing `install.sh` with SIGKILL leaves an ssh process and a `/tmp/fleet.*` folder (mode 700) with the answers and public keys on the workstation | Leftover files, no secrets beyond the answers | Delete the folder |
| 9 | The apt signing keys of Tailscale and Docker are downloaded over HTTPS without a pinned checksum | Trust rests on HTTPS to the vendor | None |
| 10 | A machine damaged by a power cut during an early version of the `sshd` role could not be repaired by the installer | Fixed for new runs. Repair of an already damaged machine is not tested | Reinstall the machine |
| 11 | A local user on the central machine, or a container with `--network host`, can use the machine's Tailscale SSH rights | Root on every server the policy lets `tag:fleet` reach. Containers on Docker networks are blocked | Keep only the admin user on the central machine. Accepted by the owner: `DECISIONS.md` 50 |
| 12 | The user of the first login, when it is not root and not the admin user, keeps its key login on 22 (until lockdown) and 5822, and its sudo | A second account with full rights stays | The installer prints the command that turns it off: `sudo usermod --lock --expiredate 1 <user>`. The notice is not yet tested on a droplet |
| 13 | `install.sh` does not stop on SIGTERM until its `ssh` process ends, which took over a minute | Slow to stop | Stop the `ssh` process too |
| 14 | "Dokploy was not started" also appears when the panel already runs and the firewall check fails | Misleading text. The panel may be public in that state | Run the `firewall` role, then the setup again |
| 15 | `fleet-audit` lists a Docker network with a custom bridge name under `other_firewalls` | False alarm | Ignore it |
| 16 | `fleet-restore-ssh` puts back the firewall from before the first lockdown | UFW rules added after lockdown are gone | Add them again |
| 17 | A Tailscale SSH rule with `check` makes `install.sh --lockdown` wait for the browser approval | The proof login hangs until approved or the undo runs | Approve it in the browser, or use `accept` for the owner's login |
| 18 | After lockdown `install.sh` still tries the public address first | 15 seconds of waiting per port on each run | None needed |
| 19 | The reload guard and the rule against port 22 from containers are not tested on Ubuntu 26.04 or together with lockdown | Being tested in Phase 0 | |
| 20 | The firewall role replaces `/etc/ufw/before.init` and `after.init` | Hooks an owner wrote there are lost. Matters for machines already in use | Move such hooks elsewhere first |
| 21 | For a first login with a sudo password: a second factor for sudo and `requiretty` are not supported, and with `rootpw` or `targetpw` root's password is needed | The installer stops before anything is changed. sudo's own message is shown above the error | Use root, or remove the setting first |
| 22 | `bash -x install.sh` prints the sudo password and the Tailscale key | Secrets in trace output | Do not share such output |
| 23 | Scanners can fill sshd's `MaxStartups` on a new public machine. The installer's key check tries once | It could wrongly say that no key works. Seen only as dropped test logins, not in the installer | Run the same command again |
