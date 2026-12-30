# Fleet: Known issues

| | |
|---|---|
| Version | 0.16.1 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-30 03:01 CST |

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
| 20 | The firewall role replaces `/etc/ufw/before.init` and `after.init` | Hooks an owner wrote there are lost. Matters for machines already in use | Move such hooks elsewhere first |
| 21 | For a first login with a sudo password: a second factor for sudo and `requiretty` are not supported, and with `rootpw` or `targetpw` root's password is needed | The installer stops before anything is changed. sudo's own message is shown above the error | Use root, or remove the setting first |
| 22 | `bash -x install.sh` prints the sudo password and the Tailscale key | Secrets in trace output | Do not share such output |
| 23 | Scanners can fill sshd's `MaxStartups` on a new public machine. The installer's key check tries once | It could wrongly say that no key works. Seen only as dropped test logins, not in the installer | Run the same command again |
| 24 | `ufw disable` or `ufw reset` on a locked machine opens 5822 at once, and on a central machine also the Dokploy panel (3000) over IPv6 | Open until the `firewall` role runs again | Never turn UFW off by hand. Run the setup again |
| 25 | A locked machine whose Tailscale is taken down can be reached only through the provider's console | No remote way in | `fleet-restore-ssh` on the console |
| 26 | After a power cut during lockdown, the undo waits its full 15 minutes again | Slow return of access | Wait |
| 27 | A lockdown fact written by hand makes an ordinary run close public SSH without a login proof from outside | Possible lockout, only by the owner's own hand | Do not write the fact by hand |
| 28 | An owner's `ufw reject` rule on 22 or 5822 makes lockdown fail, because a refused connection counts as open | Lockdown stops, the machine is as before | Use `ufw deny` |
| 29 | Lockdown's check that SSH is closed does not see a rule in `before*.rules` for a single interface or source address, or a listener the owner allowed on another port | Something may stay reachable | Look from outside after lockdown |
| 30 | Once, on Debian 13, lockdown's own undo could not start sshd (`systemctl start ssh.service` failed) when `fleet-rollback run` was started by hand at the same moment. Not reproduced in 60 further tries | The machine stayed closed with Tailscale SSH working | Run the setup again |
| 31 | If someone uses the undo during lockdown and lockdown's own undo then fails, an armed state can stay that later closes SSH without a login proof. On a locked machine with firewall drift, an undo within about a second of the re-arm could be confirmed as locked. Found by reading | Rare races | One job per machine |
| 32 | `fleet-restore-ssh` run while a locked machine switches to `fleet_sshd_mode: off` is reversed by the failing run | Has to be run again | Run it again |
| 33 | An ordinary `install.sh` run prints "Public SSH is closed." from the fact alone, and never checks IPv6 from the workstation | Wrong when a rule was added after lockdown | Look from outside |
| 34 | Two installers for one machine at the same time collide while copying | One or both fail. The machine ends locked or as before, never in between | One at a time |
| 35 | When Tailscale is only stopped, an ordinary run shows an empty sign-in link and waits up to 15 minutes | Slow, unclear failure | `sudo tailscale up` on the machine |
| 36 | On a fresh central machine the tailnet certificate can take about two minutes, so 8443 and 8444 give a TLS error at first | Short wait after the install | Try again |
| 37 | `install.sh` uses a fixed 5822 and ignores `fleet_ssh_port`. It also repeats 8443 and 8444 | With another port, `--lockdown` refuses (nothing is changed), and the checks from outside look at the wrong ports | Keep 5822, 8443 and 8444 |
| 38 | When the address given to `install.sh` is the Tailscale one, the final check of the private ports runs against it | On the central machine a good run ends with an error, because the panel and Fleet are meant to answer there | Give the public address |
| 39 | `fleet_setup_ssh_keys` is described as removed after Tailscale is verified, but no role removes it | A temporary setup key would stay. Nothing uses the setting yet. To be built with the bootstrap jobs in Phase 2 | Remove the key by hand |
| 40 | `fleet_ssh_port` is not validated. With 22 the `sshd` role stops with a misleading message | Unclear failure, nothing changed | Use another port than 22 |
| 41 | No role can open a port only after the `firewall` role ran | A tailnet-only port added to the SSH server would be public during the first run until the firewall is up. Matters only for a future setting | None needed now |
| 42 | The real release path has never run: the workflows on GitHub, keyless signing, pulling from the public registry, reading the real release list. Every update test used a test registry, test list and test key | The first real release may fail in ways the tests could not show | Publish the first release and install from it before relying on updates |
| 43 | `install.sh --update` and `--restore`, and `sudo fleet setup`, do not exist | A restore onto a new machine is done by hand: install, then `sudo fleet restore <file>`. That whole path is untested | Follow `docs/operations.md` |
| 44 | No warning when the backup schedule is switched off, because no screen can switch schedules yet | None now | None needed now |
| 45 | When the `fleet_app` role repairs a missing `compose.yaml` it reports `changed=0` | A repair is not visible in the run summary | Read the task output |
| 46 | A local user on the central machine, or a container there with host networking, can reach Fleet's port on the loopback and forge the owner's login. Same cause as 11 | Anyone with a shell on the central machine is the owner. Accepted by the owner for now (decision 50) | Run nothing untrusted on the central machine |
| 47 | A failed undo is not tried again. If Docker restarts during an undo, the updater ends and Fleet stays stopped | The page is down until someone acts | `sudo systemctl restart fleet-updater` on the central machine |
| 48 | A clone from before the downgrade check has no check, so `install.sh` run from it still replaces the `fleet` host program with an older one | Only clones older than the first release | Run `install.sh` from the newest release |
| 49 | An update does not wait for a running scheduled task | The nightly backup of that night can be missed. No partial file stays | None needed |
| 50 | When another change holds the updater's lock for over 60 seconds, the page says the updater did not react and withdraws the request | Confusing message, nothing is installed | Press the button again |
| 51 | After more than 14 days without power in the middle of an update, the nightly cleanup can delete the backup that the undo needs | The undo cannot run by itself | `sudo fleet restore <file>` with another backup |
| 52 | Go back does not check that the old images are still on the machine before it stops Fleet | Fleet is down while they are pulled, and a registry fault ends in an undo | None needed |
| 53 | Setting changes applied by `install.sh` can restart Fleet while a job that started a moment before is running | That job is cut off and marked interrupted | Run `install.sh` when no job runs |
| 54 | The signer check is case-sensitive, so a repository address with other capitals than GitHub's makes every signature fail | Updates are refused. Safe | Use the address as GitHub writes it |
| 55 | `release.yml` has one concurrency group for all tags, so a third tag pushed quickly cancels the waiting second release | A release is skipped | Push one tag at a time |
| 56 | The browser tests fail now and then: a free port can be taken by another process between finding and using it (`tests/startFleet.ts`), and the browser reports a network change when Docker changes interfaces | A test run, also in CI, can fail without a fault | Run again |
| 57 | A power failure during the download of an update leaves Docker with a broken image, and the same update fails on every retry (3 of 3 tries). A cut after the download is handled | That update cannot be installed until the image is removed | `sudo docker image prune --all --force`, then press the button again. In `docs/operations.md` |
| 58 | Seen once in three runs, cause unknown: after the disk was filled by root during an update, Fleet stayed down even after space was freed and `systemctl restart fleet-updater` was run. The updater does not check free space before it stops Fleet | Fleet is down until a restore | Free space, then `sudo fleet restore <file>` |
| 59 | After an update or go back that was not started with the button, the Updates page shows no progress or result and still offers to go back to the version it now runs. The change itself works | Confusing page | Reload after the change, read `sudo fleet status` |
| 60 | When the backup of a cut-off change is missing or damaged, `fleet status` advises `systemctl restart fleet-updater`, which fails again | Wrong advice | `sudo fleet restore <file>` |
| 61 | A full disk gives a Python traceback in the journal instead of a plain message | Hard to read | None needed |
| 62 | `install.sh --build` does not wait for the disk after the build, so a power failure right after it may leave a broken image as in 57. Not tested | Unknown | Run `--build` again |
| 63 | A folder or dead link whose name ends in `.unfinished` or `-wal` in the backups folder may stop the nightly cleanup. From reading, not tested. The same for a backup's own name is fixed | Old backups pile up | Remove the odd entry |
| 64 | A correctly signed release decides everything about the containers: a test release with a privileged container, the Docker socket and a public port was installed as written. The updater checks the signer, not the content | Whoever can make `release.yml` sign at a `v*` tag has root on every central machine. The tags are protected by a ruleset | Keep the ruleset and the account safe |
| 65 | `fleet_build: false` saved in `/etc/fleet/bootstrap.yml` silently defeats `install.sh --build` | The build option does nothing on such a machine | Remove the line from the file |
| 67 | On a reload, a phone still shows one change: the menu button, and on the machine page the detail columns, the heading and tabs that do not fit. On a computer the picture is steady since the fix; a pure white border was never reproduced, so the owner has to confirm. A changed choice of table columns is applied just after load | Cosmetic | None |
| 69 | Nothing calls the function that publishes machine names in DNS yet: the job engine's DNS step is not merged. `FLEET_SECRET_KEY` is not set by the installer either, so the Porkbun keys cannot be saved on an installed machine | DNS works only in tests and in the proof script | Wait for the job engine |
| 70 | Not done for DNS in Phase 2: a preview of the DNS changes on the review screen, a warning when a chosen name already exists in DNS, the 15-minute read of records | The owner sees DNS changes only in the job log | None |
| 71 | A click on a button right after a page loads can be lost before the page's scripts are ready, seen with "Back up now" on a slow connection | The owner has to click again | Click again |
| 72 | The browser test "stays usable with 50 machines" sometimes misses its 5-second limit when the workstation is busy | A test run fails without a fault | Run again |
| 73 | On a phone the menu drawer stays open after a link in it is tapped | The owner closes it by hand | Tap outside the menu |
| 74 | Not detected yet: maker, model, serial number, BIOS, disk model and health, and the other sections of "System details". Specs of machines other than the central one wait for the job engine. No warning when a missing address is still used | Those fields stay empty | Type them |
| 75 | The data a provider gives a machine was checked only on one provider. Elsewhere Fleet falls back to what the interfaces show. Physical machines, RAID, ZFS, Btrfs and Proxmox were tested only with made-up data | A description may be missing or less exact | Label the address |
| 76 | A new `fleet-audit` reaches a machine only through `install.sh` or a setup job, not through the update button | After an update, new detected fields stay empty until the installer runs | Run `install.sh` again |
| 77 | The detection of RAID arrays, ZFS pools, LVM and Btrfs for the Disks tab has only seen samples written by hand, never a real machine. `fleet-audit` 1.3.0 was not run as root or inside its service. Not seen: disks behind a hardware RAID controller, two paths to one disk, disks of a container. Issue 74 is out of date about the disk model | Compare the tab with `lsblk`, `zpool status`, `pvs` and `/proc/mdstat` on the first Proxmox node |
| 78 | A page that was open while Fleet was updated or restarted can show "This page could not be loaded. The reason is in Fleet's log" on the next click, and the log has nothing. Seen once by the owner on the live machine during a deploy; not reproduced afterwards, so the cause is assumed | Reload the page. To fix: reload by itself when the version changed, and say so instead of pointing at the log |
| 79 | `fleet status` with a damaged `state.json` ends in a Python traceback, and `fleet install X` typed by hand still takes a missing `state.json` for a first install. Only `install.sh` and the role stop | Follow "When something is wrong" in `docs/operations.md` |
| 80 | Not tested on a machine: the downgrade repair in the docs except with `state.json` missing, an empty `updater.json` on a new machine, and the role alone after the flag became valid for one run only. Two of the downgrade fixes had no independent review | None needed in normal use |

