# Fleet: Progress

| | |
|---|---|
| Version | 0.65.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2027-01-01 20:55 CST |

## Standing rules for everyone working on this

- Keep `AGENTS.md` and `docs/` current **in the same change as the code**. A change is not finished
  until they match, and review checks this.
- Docs say what the code cannot: why it is this way, what was tried and failed, what breaks if it changes.
  Link to files instead of repeating code. Describe only what exists now. Plans stay in `FLEET_SPEC.md`,
  decisions in `DECISIONS.md`. Where the build differs from the spec, say so in the docs.
- Every doc starts with a version, created and last modified timestamps. Raise the version on each change.
- Public repository: example names only, no secrets, real domains or addresses.
- `AGENTS.md` stays under 150 lines. `CLAUDE.md` contains only `@AGENTS.md`.
- At the end of each phase, a fresh agent that reads only `AGENTS.md` and `docs/` is asked to explain one
  realistic change. Whatever it cannot find or gets wrong is fixed.

- Anything only the owner can do, and any decision waiting for the owner, goes in `TODO.md` with the choice in
  use until it is answered. Remove the entry when the owner has dealt with it.

- Test machines (owner, 2026-12-29): up to 8 at once, and upgraded base snapshots may be used to skip the package
  upgrade. The last proof of a change to `bootstrap/` still runs on the provider's plain image.

## Setup check (done)

| Check | Result |
|---|---|
| Credentials for the VM provider, DNS, Tailscale, heartbeat service and GitHub | All answer. Create and delete tested on each |
| Create and delete one VM | Works. No provider firewall attached: a listener on a random high port answered from outside over IPv4 |
| Actions can publish a package | Works. An image was pushed, signed without a key and verified in the workflow. It can be pulled without a login |
| IPv6 from the build workstation | **Not available.** IPv6 tests from outside run from a second VM |

## Phase 0: Central machine and compatibility test (done, merged to `master` on 2026-12-29)

The documentation test ran: a fresh agent could not plan a change to the machine setup from the documents alone. The gaps are fixed on `phase-1`, and a second fresh reader could then plan both changes. Code faults found on the way are `KNOWN_ISSUES.md` 37 to 41.

| Part | State |
|---|---|
| Role layout and shared variables | Done |
| Compatibility tests by hand | Done. A Tailscale Service passes the owner's identity headers and removes forged ones. Dokploy set up a remote server over the tailnet on port 5822 and deployed an app, with 22 and 5822 closed from outside on IPv4 and IPv6. Tested over HTTP only: certificates were off on the test tailnet. See `docs/integrations.md` and `docs/security.md` |
| Installer, `base`, `user`, `sshd` | Merged. Tested by its author on Debian 13, Ubuntu 24.04 and 26.04: fresh install, second run with no change, dropped connection, failure and resume, password start. Not yet tested by a second agent, or together with the other roles |
| `tailscale`, `firewall`, `docker`, undo tool | Merged. Tested by its author on all three systems: join with a key and with a link, second run with no change, ports closed from outside on IPv4 and IPv6 (also Swarm and a second interface), same after reload and restart, undo with and without a restart in the middle, restore with no network. Not yet tested together with the other roles |
| `dokploy_panel`, `dokploy_remote`, `fleet_app` placeholder | Merged. Tested by its author on Ubuntu 24.04 only, with a hand-made firewall. Not yet run with the real `firewall` and `docker` roles |
| `audit` | Merged. Tested by its author on all three systems. 41 unit tests |
| `lockdown`, `install.sh --lockdown`, `fleet-restore-ssh` | Merged. Tested by its author on all three systems: public SSH closed on IPv4 and IPv6, Tailscale SSH works, repeat runs change nothing, restore with no network, `fleet_sshd_mode: off`. Failure cases (Tailscale down, Tailscale off at boot, killed installer, failure while applying) all undid themselves, but ran on earlier commits |
| Second agent breaking the installer and the SSH roles | Done and merged. 12 starting states that locked everyone out now stop with an error and root still working. Fresh install and unchanged second run pass on all three systems. Open items are in `KNOWN_ISSUES.md` |
| Full run of the installer for the central machine by a separate tester, who tries to break the firewall and sign-in | Done and merged. Passes on all three systems, also with another SSH port and a first login that is not root together, from a workstation with Ansible, and over HTTPS with a real certificate. Found and fixed: `ufw reload` opened every port for about a second, a container on the central machine was root on every server, a rule put before Fleet's Docker rules went unnoticed, the inventory example did not work, Docker restarted at the end of the run |
| Separate tester tries to break lockdown, and the firewall fixes together with it | Done and merged. Fresh install and lockdown by name pass on plain images of all three systems, closed on IPv4 and IPv6 from three places. No new connection gets in during a reload, before or after lockdown. Found and fixed: a power cut right after the confirm reopened SSH, and a reload cut off half-way opened a locked machine. Open items are in `KNOWN_ISSUES.md` 24 to 36 |
| Installer accepts a first login whose sudo asks for a password | Done. Tested by its author on all three systems and by a second agent on Debian 13 and Ubuntu 26.04: central playbook, SSH password with sudo password, 17 odd passwords, 15 sudoers variants, no lockout. The second agent's fixes are merged |

Open points:

- `--build` cannot work from a copy of `bootstrap/` alone, because the app's source is elsewhere. To be decided in Phase 1.
- The identity header test over HTTPS passed for the machine's own tailnet name. For a Tailscale Service it ran over HTTP only.
- Left for the end of Phase 0: reinstall a machine from nothing with the final commit, and the documentation test by a fresh agent.
- Web app, when machines exist in it: a button that turns off a first login user that is neither root nor the admin user (`DECISIONS.md` 51).
- The installer's notice about such a user is written but not yet run on a droplet.

## Phase 1: Core inventory (done; released as 0.1.0 to 0.1.4)

| Part | State |
|---|---|
| Project setup, database schema, shared types, sign-in | Merged into `phase-1`. 177 unit and 24 browser tests pass, both images build and run on a workstation. Not yet tested behind a real Tailscale Serve: part of the releases work |
| Naming, identifiers, reserved labels, locations with IP lookup, seed data | Merged, and the screens use it. 631 unit and 86 browser tests pass. Not done: the monthly refresh of the lookup file (needs the scheduler from the releases work), a warning for names that exist in DNS or on the tailnet |
| First-run setup, dashboard, detail page, role picker, add a machine | Merged. 527 unit and 78 browser tests pass at computer and phone size, light and dark. Not built yet: retiring or deleting a machine (a draft added by mistake cannot be removed), tree view, edit table, CSV |
| Releases, images, the update button, backups, `fleet_app` role | Merged into `phase-1`, with the fixes of a code review and of a second agent who tried to break sign-in, updates and backups on droplets (no way past sign-in found; fresh install on a plain image twice, second run `changed=0`). 761 unit and 98 browser tests pass. Open: known issues 42 to 64. Not done: the first real release, the flag for a downgrade (decision 100) |
| Full disk, downgrade flag, installer faults | Merged. Each was shown on a real machine by a tester: Fleet runs and recovers with 0 bytes free, an older version stops without `--allow-downgrade`, and the seven open installer entries are fixed |
| Releases | `v0.1.0`, `v0.1.1` and `v0.1.2` published on 2026-12-30 by `release.yml` from `master`, each with two signed images and a signed `fleet-release.json`. A tester installed 0.1.0 from the public release on Ubuntu 24.04 and Debian 13 droplets, updated with the button to 0.1.1 and 0.1.2, went back and forth, and tried 15 bad releases: none was accepted. Open: the undo after a cut while containers are replaced |
- **Live machine (owner's request, 2026-12-29):** one extra droplet, outside the limit for test droplets, runs the latest merged state of the app for the owner to look at over the tailnet. The lead redeploys it after every merge into the phase branch, with a script outside the repository that builds the images on the workstation and loads them over SSH. It is not installed from a release.

## Phase 2 and 2b: Bootstrap from the app, Domains and DNS (closed and released as 0.2.0 on 2026-12-31)

| Part | State |
|---|---|
| Names in DNS, detection, addresses and disks | Merged. Reverse names and a Disks tab with arrays and pools. The disk detection for RAID, ZFS, LVM and Btrfs has only seen samples |
| Job engine | Merged: Ansible in the worker, sealed keys, three jobs at once, host key reading, login test, setup. The Tailscale client is entered in Settings > Integrations |
| Wizard to add and set up a machine | Merged and proven on VMs of Ubuntu 24.04, Ubuntu 26.04 and Debian 13: three setups at once, every kind of login, the failure messages, cancel, a killed worker, a cut-off after root was closed, a full disk. Not seen from the internet and not on IPv6 |
| Full disk with jobs, inline editing of details | Merged |
| Lockdown from the app, first-login user | Merged. Shown on droplets from the page: closed on IPv4 and IPv6, and the undo came back by itself after a tailnet cut, a killed worker and a forced restart |
| Proxmox nodes | Setup from the app is merged: repositories, UTC, user and keys, Tailscale, passwords off, Proxmox's firewall, read-only API account, names, facts. Shown on a droplet with Proxmox VE 9: fresh node, second run, undo after a killed worker, a node set up by hand. Guests have a table of their own and a tab on the node's page, read every 5 minutes; shown on a node inside a VM. The owner set up a real Proxmox server from the live app on 2026-12-30, over its tailnet address with Fleet's key. Default deny for what comes in to a node is merged and shown on nested nodes; the owner's server still has the older rules The first real node was set up from the app by the owner, and has the default-deny firewall since 2026-12-30: no port answers on its public IPv4, ping does. |
| Kind is hardware, role is software; reserved names | Merged (owner, 2026-12-30). "What is it?" offers VPS, Dedicated server, SFTP storage and Network device; Proxmox node and TrueNAS are roles. A name on the list of reserved names can be given to the machine that has it, after a confirmation |
| Containers and Tailscale SSH | A tester found that containers on the central machine reach port 22 on the tailnet whenever Tailscale starts. Fixed, merged and released as 0.1.2 |
| Tailscale SSH for the first login (one join command) | Merged. One command on the machine, then the normal wizard; shown on Ubuntu 24.04 and Debian 13 guests in 4 to 5 minutes. The owner adds one SSH rule to the Tailscale policy; Fleet shows it |
| Machines at home, network devices, SFTP storage | Merged: each asks only for what it needs; setup and lockdown keep SSH open from the confirmed home network (shown on VMs); "rented or at home" can be corrected on a machine nothing was done with. Since Phase 3 Fleet connects through the home gateway |
| Guides | Merged: a Guides page with search, a guide per way of adding or recovering a machine, each checked against the code, and links from the screens. Two testers followed them on machines and the faults of both rounds are fixed. Six guides carry the tested mark with its limits; closing public SSH, locked out and the first-run setup do not |
| DNS preview on the review screen | Merged: the review of a setup and of a new identifier shows each record as new, staying, changing, removed or in the way, from the same plan the job uses. Tested against the test double of Porkbun only |
| The updater after a cut | Fixed, merged and released as 0.1.3: 42 of 42 cuts recovered, where 11 of 16 stayed down before |
| Break-it test of the lockdown | Done on droplets: the lockdown held; five faults of the undo and of the "closed" state were found, all in the releases up to 0.1.3. Fixed, merged and released as 0.1.4. A final test of the development branch from the internet found no lockout; a test of the published 0.1.4 from the internet (fresh install, upgrade from 0.1.3 by the notes, cut tailnet, full disk) found none either. One small fault of a damaged older copy is in 0.1.4, stated in its notes, and fixed in 0.2.0 |
| Domains and DNS (Phase 2b) | Merged: one Domains page for all domains with a choice of domains, names, other records, history and undo; pointing a name at a machine with a check before saving, a wait for the domain's nameservers and then public DNS, a test of the site and Point back. A different agent tested it against the real provider: no data loss and no wrong change; four rounds, and the faults of each are fixed. The fourth checked the last two fixes (public DNS asked only after two right looks; an address update that is out of date). Not tested with real data: two managed domains. CI runs on the trunk through a draft pull request and is green; `master` with 0.1.4 is merged into the trunk. A reader who had only `AGENTS.md` and `docs/` planned a change, and the eleven gaps that showed are closed |

- **Test machines:** VMs on the owner's Proxmox server by `~/fleet-build/scripts/pve.sh` where the test allows it (owner, 2026-12-30). Droplets only for what needs a public address or IPv6.

## Phase 3: Monitoring (closed and released as 0.3.0 on 2027-01-01)

| Part | State |
|---|---|
| Foundation | Merged: schedules for each machine, the audit on a schedule, one migration, shared types, the outbox, and stand-ins for the tasks, jobs, tabs and roles of the other packages. Reviewed by a second agent. Shown on one Ubuntu 24.04 guest with the real worker. "Monitoring: the foundation" in `docs/architecture.md` has the packages and where each adds its work |
| Checks | Merged: the engine, the expected state, the look from outside, the hourly check, the page Checks. Reviewed by a second agent. Shown on two Ubuntu 24.04 guests with the installed Fleet: a new user, a new key, a container port, SSH on another port and UFW off were each found by the next check, told once and ended by **This is expected**. Not shown: IPv6 from another machine, a real public address, and a Proxmox node |
| Schedules and notifications (package D) | Merged: Settings > Schedules, the tab of a machine, Settings > Notifications, the sender and the daily summary. Shown with the built processes on the workstation, with ntfy.sh, and with local stand-ins for a webhook and Discord. The summary was tried with made-up findings |
| Diagnostics | Merged: Settings > Diagnostics with the two limits and the times of tasks, jobs and steps. Not shown with a real machine |
| Package I: Tailscale, matching, Discovered, health status, dashboard | Merged. Never tried with a real list of devices: the owner's client needs the scope "Devices, Core: Read" |
| Tab System and the sections of the audit behind it | Merged: `fleet-audit` reads software, schedules, containers, updates, routes and the firewall of a Proxmox node, and the tab shows each section with its changes and a search. What was tried is in `KNOWN_ISSUES.md` 207 |
| Updates of a machine and the page Updates | Merged: installing security updates, restarting a machine and its schedule are jobs, and the page lists all machines by urgency |
| Home gateway | Merged: Fleet reaches machines at home through their gateway, asks network devices, and makes the open ports of a home findings of the checks. The limits are in `KNOWN_ISSUES.md` 225, 226 and 252 |
| Fix it and the tab Firewall | Merged. Shown on guests of Ubuntu 24.04, 26.04 and Debian 13 with the real worker code: the five changes of the spec, a cut tailnet, a restart and a killed worker. Not tried: a machine at home and a real public address |
| Pulse and traffic | Merged: `install.sh --pulse` runs Pulse on the central machine, the worker reads it, a setup and a button install its agent, and the tab Usage shows the values and the traffic of the billing period. Its backups are made with those of Fleet and restored with `fleet restore`. Not tried: a real Proxmox node in Pulse, and the policy for the Service `svc:pulse` |
| TrueNAS | Merged: tab, checks, updates, look from outside and guide, from Pulse and without a key in Fleet, and the setup with a temporary admin key (section 8 of the spec). A key in Fleet is an extra that waits for the owner's answer (`TODO.md`). The step for the log servers is 4E |
| Updates on several machines, the restart window | Merged: one machine after the other with a stop at the first problem, and a weekly window in which a machine restarts when it needs it. Shown on three guests of Ubuntu 24.04 with the real worker: a run that stopped at a held package lock, a killed worker, a window that opened during a job, one over midnight with two machines of the same main role, and a machine that did not come back. Not tried: a machine behind a home gateway and other systems |
| The migration at the end of the phase | Merged: `0008_parked_state` (`DECISIONS.md` 464 and 465) |
| Documentation test by a fresh agent | Done: it planned four changes from `AGENTS.md` and `docs/` alone. The gaps and false statements that it found are fixed |
| The acceptance test of the phase | Done, on the merged state. What it found is fixed or in `KNOWN_ISSUES.md`. What it could not test is there too (412 to 415), above all Pulse on machines other than the central one |

## Phase 3a to 3d: Hardware, uptime, SFTP storage, benchmarks (closed and released as 0.3.0 on 2027-01-01)

| Part | State |
|---|---|
| Foundation | Merged: one migration (`0009_uptime_and_sftp`), shared types, settings and the places where each package adds its work |
| 3a Hardware health | Merged, with four rounds of fixes after a test on a guest and four reviews. Shown on an Ubuntu 24.04 guest: a degraded array, a stopped filesystem, a flood of kernel messages and a damaged journal. Not shown: real failing disks, ZFS on a real node, and the Ansible role after the last change. What stays open is in `KNOWN_ISSUES.md` 485 to 489 |
| 3b Uptime monitoring | Merged. The test on a full Fleet with three checking machines found that every "Done when" item holds, and four faults in alerts. Their fixes are merged and shown on guests. A review of those fixes found four more (a missing IPv6 answer of DNS ends an outage, one line of a checking machine can block the worker, and two others). Their fixes are merged too. Not tested: a real public name, IPv6 of a provider, and a real certificate near its end |
| 3c SFTP storage | Merged, with the fixes after a test on guests. The last fixes were reviewed by nobody but their writer |
| 3d Benchmarks | Merged. The test on a full Fleet found that every "Done when" item holds, that the `fio` settings are those of YABS and the results agree with it, and no fault of safety. Found: warnings by chance for blocks of 512 KB, traffic spent for nothing on a very fast link, and smaller ones. Their fixes are merged. Not tested: a real Proxmox node and ZFS |
| The rule of the checks for what cannot be seen | Merged: a finding never ends only because its evidence is gone (`DECISIONS.md` 580 to 584, 595 and 596) |

## After 0.3.0, on `phase-3`

For the next release. The texts for the owner are in `releases/NEXT.md`.

| Change | State |
|---|---|
| Benchmarks in the style of the other screens | Merged, with a browser test. See commit `b4b37fbf` |
| Settings > General | Merged, with a browser test. See the merge commit `1e717da2` |
| The panel Getting started, which replaces Settings > Setup | Merged, with unit and browser tests. See the merge commit `1e717da2` |
| All texts reworded, "Fleet host", and the glossary `docs/writing.md` | Merged. See the merge commit `dae8a675`. The terminal texts of `bootstrap/` are not reworded (`KNOWN_ISSUES.md` 570) |
| The server refuses fixes that the pages do not offer | Merged, with unit tests. See commits `14990d4d` and `c65f8c66` |
| The heartbeat is sent only while the web app responds, asked through a socket in a volume in memory | Merged, with unit, integration and browser tests. See the merge commit `44715519` and `a01dd300`. What it does not notice is in `KNOWN_ISSUES.md` 575 |
| Fleet starts on a full disk also after a clean stop | Merged, and already in 0.3.0. Shown on virtual machines in the second round of update tests |

`phase-4` has all of them, and the release commit of 0.3.0 (`3412bbfc`).

## Phase 4: Services and logs (being built)

| Part | State |
|---|---|
| Foundation | Built: the migration `0010_services_and_certificates` for 4 and 4b, the clients of Dokploy and VictoriaLogs, and the places where each package adds its work. Both clients were tried against the real programs or with their recorded answers. No page shows anything of it |
| 4A, services | Built on the branch `p4-services`, with 4B in it: the page Services, the tab of a machine, the count on the dashboard, and the warning for an app in error. Proved on two Proxmox guests. |
| 4B Dokploy in the setup | Built on the branch `p4-dokploy`. What was proved on real machines is in the report of the package |
| 4C: log servers and the sending of logs | Built on the branch `p4-logs`. Each log server was away for 30 minutes on test machines, see `docs/testing.md`. Containers reach neither port of a log server, except Fleet's worker 9427. The 30 minutes were before the fixes of the review (`KNOWN_ISSUES.md` 530). Not yet tried by a second agent |
| 4D, errors from the logs | Built: the count on the dashboard, the tab Errors, hiding, and the check for logs that stop. Proved with the role `logs` on three Proxmox guests and two log servers: counts on both, lines stored twice after a kill, one and both servers away, and silence on one server |
| 4E: logs of TrueNAS | Built on the branch `p4-truenas-logs` and proved with TrueNAS 25.10.10 on a virtual machine and two log servers. 25.04 was not tried. Not yet tried by a second agent |

## Next

1. Phase 4 is built on the branch `phase-4`, which also has `phase-3`. Merged there: the foundation (migration
   `0010_services_and_certificates`), services, Dokploy in the setup of a machine, the delivery of logs to two log machines, reading
   errors from the logs, the logs of TrueNAS, and the closing of the ports of the log servers to containers. A separate agent tried
   to break the delivery of logs and found ten faults. Running: the log servers are moved from Dokploy to a role with systemd units,
   together with the fixes of those faults. After that: a second short break test, the acceptance test of Phase 4, then Phase 4b.
2. The tree view, which is in the Phase 3 scope of `FLEET_SPEC.md`, is not built and moves to a later phase. The owner has been told.
3. What 0.3.0 was released without testing, listed below.

**Not tested before 0.3.0:**

- One acceptance test of 3a to 3d on the merged state, and the documentation test of 3a to 3d by a fresh reader. Neither was run.
- Anything on rented servers. The provider of the test servers has locked the account, so the tests ran on virtual machines of a Proxmox
  server. A real public address and the IPv6 of a provider were not tested.
- Parts of the update from 0.2.0: the download from GitHub, its signature and the images built by Actions (first tested after the release), an
  update that restarts the machine, a restart of a Debian 13 machine with a full root disk, a disk that fills between two migrations, and
  Ubuntu 26.04.
- A fresh installation of 0.3.0. All test machines were updated from 0.2.0.
- In the acceptance test of Phase 3, four of the six "Done when" items of section 13 of `FLEET_SPEC.md` held. Live data of Pulse holds for the
  central machine only, until the owner adds the policy rule in `TODO.md` row 12. TrueNAS was not in that test.
- After the last fixes of the firewall, a repeat of the take-back of `fleet-rollback load`. The package guard was repeated and works: with a line
  waiting in the files of UFW, a new installation of `openssh-server` opened port 5822 on a machine without the guard and not on one with it.
  The warning about a missing guard appears, and **Fix it** installs the guard. The known limits are in `KNOWN_ISSUES.md` (502 to 509).

The candidate passed two rounds of update tests, the first as `a1d10426` and the second as `b7dd8ba7`, from the published 0.2.0 on Ubuntu 24.04 and Debian 13 virtual machines on 2027-01-01: `install.sh`, the
button with a test release, **Go back**, a full disk, and interruptions. Data was kept, closed SSH stayed closed, and the
saved audit was newer than the program before the run ended.

The published 0.2.0 was looked at from the internet, on rented servers: a fresh installation, the update from 0.1.4 with the button and
with `install.sh`, and a power cut. Not tested: an update of a Fleet that has already set up machines, one in which `install.sh` restarts
the machine, and the limits of 7 and 14 days.

Phase 2 and 2b are closed with these parts not tested: two managed domains with real data, a real provider's console, a real home router, and
the Tailscale login of another person. They are in `KNOWN_ISSUES.md`.
