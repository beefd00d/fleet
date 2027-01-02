# Fleet: guide for agents

| | |
|---|---|
| Version | 0.53.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2027-01-01 20:55 CST |

## What Fleet is

A private, single-operator web app that is the source of truth for the owner's machines. It keeps the
inventory, sets up new machines (bootstrap), and shows health on one screen. `FLEET_SPEC.md` says what
to build. This file and `docs/` describe only what exists now.

## What exists now

- `bootstrap/`: Ansible roles and `install.sh`. They set up the central machine and other machines, and close public SSH.
  They work. Known faults are in `KNOWN_ISSUES.md`.
- The web app: database with every table, sign-in, a dashboard with the panel "Getting started" for what is not set up yet, and machines that can be added and edited.
  Names, identifiers and suggested locations follow section 5 of the spec. A machine cannot be retired or deleted yet.
- Jobs: the worker sets up another machine with the roles in `bootstrap/`, started from the screens at `/machines/<id>/setup`
  and shown step by step. It reads the specs and addresses, creates the names in DNS and closes public SSH. It installs the Pulse agent once
  Pulse is connected. With the two keys of Dokploy it makes the machine a server of Dokploy. The step for logs is skipped until there is a log server. Closing public SSH, turning off the user of the first login, and changing the names in DNS
  after a new identifier are also jobs of their own.
- SFTP storage: on the tab Storage of the machine. Login with a password or Fleet's key after the owner has compared the fingerprint, then the space, the speed
  and whether new backups arrive in the folders that are watched. Fleet only looks there.
- Guides: at `/guides`, from the files in `guides/`, and over the screens that need one. A test compares them with the code.
- Services: at `/services` and in a tab of each machine, what runs there: the services of Dokploy with their live state, the apps of TrueNAS, and containers that Dokploy does not manage. The dashboard counts them.
- Checks: at `/checks` and in a tab of each machine. Every 6 hours Fleet compares each machine with its expected state (SSH, firewall, users, keys, sudo, open ports, containers, services), every hour SSH and the firewall, and looks from outside. The owner accepts what is right with **This is expected**.
  Everything critical that is new is sent at once. See "Checks" in `docs/architecture.md`.
- Notifications: the bell in the title bar opens a log of what Fleet told and of the short messages of this page. Entries are marked as read or dismissed, and a finding that is open can be fixed from there. See "The panel Notifications" in `docs/architecture.md`.
- Fixes: **Fix it** on a finding, and the tab Firewall of a machine, where rules are added, edited and removed. The owner sees the exact change first, and the machine undoes it by itself when Fleet cannot log in again. See "Fixes" in `docs/architecture.md`.
- System details: the tab `System` of a machine, with everything that `fleet-audit` says, what changed between two days, and a search in that of all machines.
- Uptime: at `/uptime` and in a tab of each machine. Websites, ports and pings, checked from the central machine and from machines that the owner chooses, over SSH and with nothing installed there. One message for an outage and one for its end. A heartbeat to an outside service tells the owner when Fleet itself is down. It is sent only while the web app responds. See "Uptime" in `docs/architecture.md`.
- Updates: at `/updates`, the waiting updates, needed restarts, automatic updates and end of support of all machines, the most urgent first. Installing is on the page of each machine, or here for several, one after the other.
- Settings: General (the timezone in which times are shown, how much runs at once, reserved names), Updates (install a release, go back), Backups (of Fleet and of Pulse: list, back up now), Integrations (the keys of Tailscale, Porkbun and Dokploy, the access to Pulse, the log servers, the location lookup, and the address of the heartbeat), Schedules (when each task runs, its next runs, **Run now**), Notifications (a webhook, ntfy and Discord), Checks (the machine that looks from outside), Health limits, Benchmarks (the traffic limit and the locations of the network test), Diagnostics (how long tasks and jobs take and wait). A machine can have a schedule of its own, on the tab Schedules of its page.
- Machines at home: one with Tailscale is the gateway of its location, and Fleet reaches the others there through it. Network devices are only watched. The ports that are open at the address of a home are listed on the page of the gateway.
- Benchmarks: the tab of that name on the page of a machine, with CPU, disk and network over time. Each month, after a setup and with **Benchmark now**, never two machines at once. A machine that is slower than usual for a week or longer gets a warning. See "Benchmarks" in `docs/architecture.md`.
- Thirty-three scheduled tasks, all in `src/shared/schedules.ts`. Of Fleet: the nightly backup, the daily check for releases, the daily refresh of what is detected (also at iplocate.io, with a key), the daily summary at 08:00 in winter,
  the open ports of each home once a day, the location database DB-IP each month, GeoLite2 of MaxMind once a day when it is chosen (`geolite_refresh`), the space of the logs once a day, the DNS records each 15 minutes, and the polls of Proxmox nodes, Tailscale, network devices and TrueNAS systems with a key (5 minutes), of Pulse, of the uptime monitors and of the messages to send (30 seconds), and the signal to an outside service each minute.
  Of each machine: a full read-only check over SSH every 6 hours, a short one every hour, the automatic updates that the machine keeps itself, the restart window, the signs of the kernel every hour, the health of disks and arrays each day, and a short and a long self-test of the disks each week and month, a benchmark each month and the CPU time that others take once a day. The table is under "A scheduled task" in `docs/architecture.md`.
- Monitoring (Phase 3) is built: the health status with its reasons on the dashboard, `/discovered` for devices that Fleet does not know, and all that is named here about checks, updates, schedules, Pulse and TrueNAS. Certificates are not.
- Errors in logs: counted every 5 minutes from the log servers, with the latest on the tab Errors of a machine, messages that the owner hides, and a check for machines whose logs stop.
  The tab Hardware of a machine shows failing disks, arrays and filesystems (Phase 3a). Fleet reads them and never repairs.
  "Monitoring: the foundation" in `docs/architecture.md` says how the parts work together.
- Updates of machines: a tab on the page of each machine with what waits, the end of support and the schedule of the automatic updates. Installing and restarting are jobs. A machine can restart by itself in a weekly window, which is off until the owner turns it on. See "The updates of a machine" in `docs/architecture.md`.
- Logs: two log servers (VictoriaLogs), installed by the role `log_server` from **Settings > Integrations**, and a program on each machine that sends its journal to both and keeps the lines while one is away. No page shows logs yet. See "Sending logs" in `docs/architecture.md`.
- The `fleet` command on the central machine: `status`, `backup`, `restore`. The same program is the updater. See
  `docs/operations.md`. The backups of Pulse are made by a program of their own, `fleet-pulse-backup`, as root.
- Pulse: `install.sh --pulse` runs it on the central machine. The worker reads it every 30 seconds, and the tab Usage of a machine shows CPU, RAM, disk, alerts and
  the traffic of the billing period.
- Names in DNS: a client for Porkbun and a function that creates the names of a machine. The setup
  of a machine calls it.
- Domains: at `/domains`, the domains that the Porkbun key sees, which of them Fleet manages, and their records with the machine that each points at.
  A record that was changed at Porkbun is shown with both values, and the owner chooses. Names are pointed at machines, other records edited, and every change can be undone.
  After a name was pointed, the job watches public DNS and tests the site. A move can be pointed back in one step. The check before a move says whether Dokploy has the domain on the new machine. Names in Dokploy without a record, or with one to the wrong machine, are suggested. Certificates are not part of it yet.
- TrueNAS: a machine with this main role is only watched. Its pools, disks, alerts, apps and version come from
  Pulse, and its public addresses are tried from outside. With a read-only key on the tab TrueNAS, an extra beyond the spec, Fleet also asks it directly. The one job that changes it is the setup with a temporary key of an administrator, which Fleet deletes at the end: see "The setup of a TrueNAS system" in `docs/architecture.md`.
- For a machine without SSH: server functions that make a key to join the tailnet, find the machine there and test a login.
  The screens before a setup use them.
- Proxmox nodes have a setup of their own, `bootstrap/proxmox.yml`. Their guests are rows of `guest`, not machines. Fleet finds them and
  shows them on the node's page, and never changes them.
- `docker/`: images for `web` and `worker`. `.github/workflows/` tests, builds, signs and publishes them, and the
  `fleet_app` role installs them.

## Run, test, release

- Web app: `pnpm install`, then `pnpm dev` with sample data at `http://localhost:8080`. Data is in `.data/`.
- Before a change is finished: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:e2e`. The browser for the last one
  comes from `pnpm test:e2e:install`. Always pnpm, never npm.
- How to add a page, server function, editable field, table, job, step of a job, scheduled task, notification address, setting or `fleet` command: "How to add"
  in `docs/architecture.md`.
- How to add a setting for the roles or the installer: "Adding a shared setting" in `docs/bootstrap.md`.
- Bootstrap roles: see `docs/bootstrap.md` and `docs/testing.md`.
- Release: write `releases/X.Y.Z.md`, set the version in `package.json` and `bootstrap/VERSION`, then the lead or owner
  pushes the tag `vX.Y.Z`. See ["Making a release"](docs/operations.md#making-a-release) in `docs/operations.md`.

## Rules that must never be broken

1. **This repository is public.** No real names, domains, addresses, machine details or secrets in code,
   tests, docs, commit messages or issues. Use `example.dev`, `atlas`, `app01.nyc`.
2. `bootstrap/` uses nothing from the rest of the repository and works with no Fleet running.
3. Every role runs alone with its tag, and a second run changes nothing.
4. Never weaken a safety rule from the spec to make a test pass. Lockdown and firewall changes always arm
   the automatic undo on the machine first.
5. Pin every version: packages, images, Ansible collections, and Actions by full commit hash.
6. No co-author or attribution lines in commits, pull requests, releases or comments.
7. Update `docs/` in the same change as the code. A change is not finished until they match.
8. Every documentation file starts with a version, a created timestamp and a last modified timestamp.
   Raise the version on each change.
9. Do not add features beyond the spec. Ideas go in `IDEAS.md`. `FLEET_SPEC.md` in the root of the repository is the authority. Its
   section 13, "Phases and acceptance criteria", lists what is in scope for each phase, and `PROGRESS.md` says which phase is being built.
   Only the owner can allow an exception. It gets an entry in `DECISIONS.md`, and the docs say "beyond the spec". Additions now: reverse DNS names (104), the limits in General and the times in Diagnostics (277, 278), the panel Notifications in the title bar (750), and a key of TrueNAS in Fleet (380), which **still waits for the owner's answer**.
   The column `ssh_access.via_machine_id` of the spec was dropped, because nothing filled it (464). Other deviations are in `DECISIONS.md` too, such as 89, 142, 143 and 184.
10. Every page, server function and route is signed in by `src/start.ts`. Never remove or go around it.
11. Browser code never imports from `src/server/`, `src/web/` or `src/worker/`.
12. A work branch adds at most one database migration, made last. Never change one that is on `master` or on the
    branch of the current phase (`phase-4` now). See `docs/data-model.md`.

## Index of docs/

- `docs/architecture.md`: processes, data flow, screens, the foundation of monitoring, the database command, how versions fit together, how to add things
- `docs/data-model.md`: tables, relations, migrations, rules the schema does not show
- `docs/bootstrap.md`: order of the roles, shared settings, SSH ports, installer, each Ansible role, how lockdown undoes itself
- `docs/integrations.md`: per outside service: endpoints, permissions, version tested, surprises
- `docs/security.md`: who can reach what, sign-in, why each protection exists
- `docs/testing.md`: how to run each kind of test, including on real servers
- `docs/writing.md`: how to word labels, messages and guides, and the one term for each thing. Read it before you write a text for the screen
- `docs/operations.md`: the `fleet` command, backup, restore, update, go back, common failures, making a release

Other files: `PROGRESS.md` (state of the build), `DECISIONS.md` (choices and reasons), `TODO.md` (what only
the owner can do, and decisions waiting for the owner),
`KNOWN_ISSUES.md`, `IDEAS.md`, `SETUP_GUIDES.md` (source text for the guides).
