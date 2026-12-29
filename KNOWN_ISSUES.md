# Fleet: Known issues

| | |
|---|---|
| Version | 0.2.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 11:09 CST |

Found by break-testing the installer and the SSH roles. None of these locks anyone out in a tested case.

| # | Issue | Effect | Way around |
|---|---|---|---|
| 1 | A second run of `install.sh` without `--machine-only` on a machine set up with it starts the central playbook | The run stops at the Dokploy firewall check or installs the central parts | Repeat the options of the first run. To be fixed in Phase 0 |
| 2 | The login proof in the `sshd` role does not see `Match Address` blocks | A block that refuses the owner's address, or opens root for one, goes unnoticed. Found by reading, not reproduced | Do not use `Match Address` on Fleet machines |
| 3 | When a changed `00-fleet.conf` fails its checks, the file is removed, not put back to the earlier version | Until the next good run, the next restart of SSH would load the image's defaults. Found by reading | Run the role again after fixing the cause |
| 4 | `--name`, `--roles` and `--domain` on a second run are ignored without a warning | The earlier answers stay | Edit `/etc/fleet/bootstrap.yml` on the machine |
| 5 | With broken DNS or a broken package mirror the installer fails with an empty reason, after up to 20 minutes | Slow, unclear failure | Read the log named in the message |
| 6 | A provider's `manage_etc_hosts: true` wins over Fleet's cloud-init file | `/etc/hosts` is rewritten after `cloud-init clean`. No harm seen at an ordinary restart | None needed so far |
| 7 | Killing `install.sh` with SIGKILL leaves an ssh process and a `/tmp/fleet.*` folder (mode 700) with the answers and public keys on the workstation | Leftover files, no secrets beyond the answers | Delete the folder |
| 8 | A first login whose sudo needs a password is refused | Not supported | Log in as root, or allow sudo without a password first |
| 9 | The apt signing keys of Tailscale and Docker are downloaded over HTTPS without a pinned checksum | Trust rests on HTTPS to the vendor | None |
| 10 | A machine damaged by a power cut during an early version of the `sshd` role could not be repaired by the installer | Fixed for new runs. Repair of an already damaged machine is not tested | Reinstall the machine |
