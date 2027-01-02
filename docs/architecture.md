# Fleet: Architecture

| | |
|---|---|
| Version | 0.146.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2027-01-02 10:18 CST |

`bootstrap/` stands alone and is described in `docs/bootstrap.md`. This file is about the web app.

## Processes

| Process | Does | Start |
|---|---|---|
| `web` | Backs up and migrates the database, fills a new one, then serves pages, server functions and `/healthz` | `src/web/main.ts` |
| `worker` | Runs the scheduled tasks and the jobs in the `job` table, as many at once as the owner allows (at first three, see "Limits and measured times") and one for each machine. Makes Fleet's SSH keys at its first start. Starts `ssh` and Ansible for other machines. Downloads the location database when it is missing or damaged at its start | `src/worker/main.ts` |

`src/web/database.ts` is a command in the `web` image. The updater on the machine runs it to back up and restore: see
"The database command".

They share the SQLite file in `FLEET_DATA_DIRECTORY` and talk through it. The one exception is the Unix socket `/socket/web.sock`, through which the worker asks before each heartbeat whether `web` works: see "Uptime". The worker waits until `web` has
applied every migration that the worker's own version knows.

**The two containers have different variables, files and programs.** Code in `src/server/` can run in both, so it takes the settings that it needs as a parameter, or
reads only what both have, like `readDefaultTimezone`. `getWebSettings` fails in the worker, because `FLEET_OWNER_LOGINS` is missing there.

| | Only `web` | Only `worker` | Both |
|---|---|---|---|
| Variables from `compose.yaml` | `FLEET_OWNER_LOGINS`, `FLEET_TRUSTED_PROXIES`, `FLEET_CENTRAL_NAME`, `FLEET_CENTRAL_LOCATION` | None | `TZ`, `FLEET_TIMEZONE`, `FLEET_HOST_DIRECTORY`, `FLEET_AUDIT_DIRECTORY`, `FLEET_SOCKET_DIRECTORY`, `FLEET_RELEASES_ADDRESS`, `FLEET_ADMIN_USER`, `FLEET_ADMIN_SSH_KEYS`, `FLEET_BASE_DOMAIN`, `FLEET_SECRET_KEY`, `FLEET_TAILSCALE_CLIENT_ID` and `_SECRET` |
| Variables from the image | `FLEET_HOST`, `FLEET_PORT` | `FLEET_LOCATION_DATABASE_ADDRESS`, `ANSIBLE_COLLECTIONS_PATH`, Ansible in `PATH` | `NODE_ENV`, `FLEET_DATA_DIRECTORY` |
| Files in the image | `data/` | `bootstrap/`, `/opt/ansible` | `dist/`, `drizzle/`, `package.json`, `node_modules/` |
| Programs | None | `ssh`, `ssh-keygen`, `ssh-keyscan`, `sshpass`, `python3`, Ansible | |
| Mounts | None | None | `/data`, `/host/request`, `/host/status` (read-only), `/host/audit` (read-only), `/socket` in memory and shared, `/tmp` in memory |
| Network | `fleet-private`. Port 22 on the tailnet is closed | `fleet-worker`, also to port 22 on the tailnet | The internet, the names of the tailnet |

The mounts are the same, so `web` could read the sealed SSH keys and logins, but nothing in it does. "What each process can reach" in `docs/testing.md` says how the tests keep it so.

## Data flow

```
browser -> Tailscale Serve -> web -> middleware: signed in? same site? -> loader or server function -> SQLite
worker  -> claims a queued job in SQLite -> runs its steps -> writes output and result back
browser -> asks every second for new output while the job runs
worker  -> a schedule is due -> runs the task in scheduledTasks.ts -> writes a schedule_run, or for a poll adds to poll_hour
worker  -> asks Pulse every 30 seconds -> snapshot, traffic_period, discovered_item. web never asks Pulse
worker  -> full_check is due for a machine -> fleet-audit over SSH -> readers -> their tables, all in one transaction
```

A page's loader puts its data into TanStack Query on the server. The browser receives finished HTML plus that data, and
continues from it without asking again.

## Updating Fleet

```
Settings > Updates -> startUpdate: no job running? -> setting fleet_update -> file request/version
fleet-updater on the machine -> checks, replaces both containers -> status/update.json
worker (old or new) -> settleUpdate: is there a result? -> clears fleet_update, writes an event
```

- While `fleet_update` says that an update is running, `claimJob` returns nothing and no scheduled task starts. The same
  while the updater's report has no result, for changes started on the machine itself.
- The page asks `/update-progress` every second, also while Fleet is away. This is a route and not a server function,
  because it is asked by the old page and answered by the new version. **Keep its address and the names of its fields.**
- The updater is outside the app: `bootstrap/roles/fleet_app/files/fleet`. The two share only files, whose format is in
  `src/shared/updates.ts`. The app must also read what an older updater writes.

What an update does to work that is running:

| Work | What happens |
|---|---|
| A job | The button is refused, and so are `fleet restore` and an `install.sh` that would change what runs. The updater asks again after the download |
| A scheduled task | Nobody waits for it. It goes on during the download, but no other one starts. Then the worker is told to stop, and Docker kills it after a minute (`stop_grace_period` in `compose.yaml`). The next worker marks the run as `failed`, and it is not repeated before its next time. After Go back or a restore the older database does not know the later runs, so a task can run again at once |
| The download of a location database | It is cancelled, and the next worker starts it again from the beginning |

### The database command

`src/web/database.ts` is built to `dist/web/database.js`. It needs only `FLEET_DATA_DIRECTORY`.

| Arguments | Does | Prints | Fleet |
|---|---|---|---|
| `backup <reason>` | Copies the database with SQLite's own backup and checks the copy with `integrity_check` | The file name | May run |
| `restore <name>` | Puts a backup in the place of the database | Nothing | **Must be stopped** |
| `copy-damaged` | Copies the files as they are, with the `-wal` file, as `damaged-<time>.sqlite` | The file name | **Must be stopped** |
| `check-idle` | Looks for a job that is `running` | `busy` or `idle` | May run |
| `log-delivery` | Reads the list of log servers and the token for sending. For `install.sh --logs` | `server <address>` for each, then `token <token>` | Keeps running |

- Exit code 0, or 1 with the reason on stderr, also for wrong arguments. `busy` is exit code 0.
- Use only small letters and hyphens in `<reason>`, at most 40. The command does not check this, but the list of backups,
  the cleanup and the updater ignore or refuse other names.
- Without a `fleet.sqlite`, `backup` and `check-idle` end with 1 and create nothing. `copy-damaged` then writes an empty
  file, so that `fleet restore` also works when the database is gone.
- **The updater starts it in a new container** (`run_database_command` in `bootstrap/roles/fleet_app/files/fleet`):
  `docker compose run --rm --no-deps -T web node dist/web/database.js <arguments>`. This has the image, user (1000),
  settings and mounts of `web` in `/opt/fleet/compose.yaml`, so `/data` is the real data folder. It takes the last line of
  the output as the answer, and gives up after 15 minutes.

Before it stops Fleet, the `fleet` program opens the file itself, read-only, and refuses it without the tables `__drizzle_migrations` and
`machine` (`FLEET_TABLES`). It does not ask the image for this, because one from before this check would not know the command.

What `restore` checks after that, in this order, before it replaces anything:

1. The name has the form `<reason>-<time>.sqlite`. A path is refused, and so is every `damaged-` copy, because what was only
   in its `-wal` file would be missing.
2. The file can be copied and opened, and SQLite's `integrity_check` says `ok`.
3. It has the table in which Fleet notes its migrations. SQLite takes an empty file for a good database, and it would become a
   new, empty Fleet.

It does **not** check from which version the file is. That shows when `web` starts: an older database is
migrated, and one with a migration that this version does not know stops both processes with "The database was made by a
newer or different version of Fleet". `fleet restore` watches the start and then undoes the restore. A backup from a
newer version that added no migration works.

The checks and the replacing are one function, `restoreBackup` in `src/server/backups/backups.ts`. Nothing checks a backup
without restoring it.

### When the updater and the images have different versions

The button replaces only the images. `install.sh` replaces the `fleet` program with the one from its clone, and then installs
the release if that is newer. It accepts an older clone only with `--allow-downgrade`, and the older program then installs the
older release itself. So all of these happen on real machines:

| Program | Images | When |
|---|---|---|
| Older | Newer | After an update with the button, or after a downgrade that was undone |
| Newer | Older | After **Go back** or an undone update, or while `install.sh` has replaced the program and not yet the images |

Each side must therefore keep working with the other:

| Between them | Rule |
|---|---|
| `request/version` | Only `X.Y.Z`, for ever |
| `status/installed.json`, `status/update.json` | The app ignores fields that it does not know. **A missing field, or a new value of `phase`, `action` or `result`, makes an older app ignore the whole file**, with a warning in its log. A field that came later, such as `setupVersion`, is optional in the app |
| `request/pulse-backup`, `status/pulse-backups.json` | Only `scheduled` or `manual`. The app asks only when the status file is there, so a machine without Pulse or with an older setup gets no request. An older app asks for none, and `fleet status` then says that the last backup is old |
| `dist/web/database.js` | Keep the commands and what they print. A new command is missing in older images, which answer with exit code 1. A new `fleet` must say so in plain words, or do without: a failing `check-idle` counts as idle |
| `fleet-release.json` | `format` is the only version number. Raise it when older updaters must refuse a release. The services must be exactly `web` and `worker` |
| `compose.yaml` | Comes with the release, so Go back brings the old one back. A setting that it needs and the machine lacks stops the update before Fleet is stopped |
| `integrations/notifications`, between two versions of the app | The file is read as a whole. A format that an older version does not know makes all addresses unreadable after **Go back**, and the owner has to enter them again |
| Health and logs | `/healthz` on `127.0.0.1:8700` answers 200. Each line of the log is JSON with `level`, `message` and `error` |

No test runs two versions together. Check a change to one of these by hand in both directions.

### A full disk in the app

`src/server/disk.ts` decides what a full disk is: `isDiskFull` for an error, `readDiskState` for the notice in
`src/components/disk/DiskNotice.tsx`.

- **SQLite cannot open the database without free space,** not even to read, because it needs a `-shm` file beside it. So
  `openDatabaseOrCopy` in `connection.ts` copies the database to `/tmp`, which is memory, and opens that one for reading.
  `getDatabase` tries the real one again at each call. A connection that is already open keeps reading.
- **The start of `web` writes nothing when nothing changed.** Keep it so: `installTriggers`, `keepSchedulesInUtc` and `seedDatabase` look
  before they write. SQLite also refuses `BEGIN IMMEDIATE` on the copy, before anything is written, so look outside the transaction first.
  When a migration, a changed trigger or the first data is needed on a full disk, `web` does not start and says why.
- **Schedules that are not in UTC yet** do not stop `web`. Its pages then show their times shifted by the offset of the timezone. They are
  converted as soon as there is space: by `getDatabase` when it opens the real database, by the worker in `cleanUp`, before its first task, and
  before a schedule is saved. Otherwise the new one would be converted too.
- **A write that fails** throws `diskFullProblem` from `errorMiddleware`, and `useChange` shows it. Each change is one
  transaction, so nothing is half saved. The locked file with the keys of an integration is replaced or
  removed after the database has saved its part: see `saveRest` of `writeSealedFile`.
- **The worker** starts no job and no task while a backup of the database would not fit, and does not download the location
  database below 3 GB. The end of a task goes through `saveWhenPossible`, which tries again every 10 seconds. Fleet's SSH
  keys are made the same way when they are missing.
- **A job that runs** goes on, because its files are in `/tmp`. A step that must save something fails with
  `jobDiskFullProblem`. Its output waits in memory and is saved together with its end: see "Jobs".
- **A login that was refused, or that a role has changed,** is saved through `saveFinding`, which waits for space. The role
  `sshd` has then closed root and passwords, so a step that failed there would leave Fleet with only a login that is refused.
  What the machine says after a lockdown, and a first login that was turned off, are saved the same way. Just before a
  lockdown changes anything a full disk makes the step fail instead, because the logins that it has proven would be old.
  While an undo waits on the machine, a login that worked does not wait for space either: the job fails and the machine goes
  back. A login that failed is still saved first. That can take longer than the undo, which runs meanwhile.
- **A restore without room for a second file** writes over the database in place, after the backup was checked. The space
  of the database is the only space that Fleet's user is sure to have.

## Where things live

| Folder | Holds | May the browser load it |
|---|---|---|
| `src/routes/` | One file per page or address. TanStack Router makes `src/routeTree.gen.ts` from it | Yes |
| `src/components/<subject>/` | What pages are made of. `AppShell.tsx` has the navigation | Yes |
| `src/functions/` | Server functions and their query options | Yes: the build replaces each handler with a request |
| `src/shared/` | Zod schemas, types and lists of allowed values. Import from `src/shared`, never from a file inside | Yes |
| `src/theme/` | Ant Design tokens, Tailwind, light and dark | Yes |
| `src/middleware/` | Sign-in and the check for requests from other sites | Yes, without the server part |
| `src/server/` | Database, settings, sign-in rules, and one folder per subject with the queries | **No.** The build stops |
| `src/web/`, `src/worker/` | The start of each process | **No** |
| `src/server/integrations/` | One client for each outside service, with a Zod schema for its answers | **No** |
| `data/` | What a new database and the suggested names start from: words, reserved words and locations. In the image of `web` | |
| `guides/` | Guides as Markdown, with lines about version and testing on top. The build puts all of them into the main script. A page with a `GuideLink` can so open them while Fleet is away, but `/guides` may not | Yes |
| `drizzle/` | Migrations | |
| `scripts/` | Development and build tools, not in the images | |
| `docker/` | One Dockerfile per process | |

Two checks keep server code out of the browser. The build refuses an import of a server folder from browser code.
Then `scripts/check-browser-files.ts` searches the finished files for the names of all settings and a few other words
(`scripts/findForbiddenText.ts`). It finds names, not values, so a value copied into browser code by hand goes unseen.
Vite copies every variable that starts with `VITE_` into browser code: never give a secret such a name.

## Screens

Routes are in `src/routes/`, components in `src/components/`, server functions in `src/functions/`.

| Address | Route | Made of | Server functions |
|---|---|---|---|
| `/` | `index.tsx` | `GettingStarted`, what is not set up yet. See "An item of Getting started". `machines/SummaryStrip`, `machines/MachineTable` with `MachineCards` and `MachineFilters`, `updates/UpdateNotice`, `machineUpdates/UpdatesCount` | `machines.ts`, `gettingStarted.ts`, `updates.ts` |
| `/machines/new` | `machines.new.tsx` | `machines/AddMachine`: machine (`NewMachineForm`), location, name. What the first step asks follows from the place and the kind. Saves nothing before the last step | `machines.ts`, `catalog.ts`, `locations.ts`, `naming.ts` |
| `/machines/fleet-host` | `machines.fleet-host.tsx` | `machines/CentralMachineForm`, also linked from `/machines/new` and Uptime until it is done: registers the machine that Fleet runs on, with what the installer knows. Afterwards it only links to the page of that machine | `fleetHost.ts`, `locations.ts`, `catalog.ts`, `naming.ts` |
| `/machines/<id>` | `machines.$machineId.tsx` | `machines/MachinePage`: order card while it waits for an address, then the tabs. See "The page of a machine" | `machines.ts`, `catalog.ts`, `locations.ts`, `naming.ts` |
| `/machines/<id>/setup` | `machines.$machineId_.setup.tsx` | `bootstrap/SetUpMachine`: connection, fingerprint, login, review. See "Before a setup starts" | `jobs.ts`, `machines.ts` |
| `/jobs/<id>` | `jobs.$jobId.tsx` | `jobs/JobPage`: steps, output, cancel, run again | `jobs.ts` |
| `/domains` | `domains/index.tsx` | `domains/DomainsPage`: all domains on one page. A choice of domains, what is about all of them, then the tabs Names (`NameList`), Other records (`OtherRecords`), History (`DnsHistory`) and Domains (`DomainRows`, with **Managed**). See "Domains and their records" | `domains.ts` |
| `/services` | `services.tsx` | `services/ServicesView`, also the tab Services of a machine. The dashboard has the number of apps (`AppsText`), and a click lists them. See "What runs on the machines" | `services.ts` |
| `/uptime` | `uptime.tsx` | `uptime/UptimeView`: a `MonitorCard` for each monitor, and `MonitorForm` in a window. The tab Uptime of a machine shows its own. See "Uptime" | `uptime.ts` |
| `/updates` | `updates.tsx` | `machineUpdates/UpdatesPage`: the updates of all servers in use, the most urgent first. `?show=` is the filter. See "The updates of a machine" | `machineUpdates.ts` |
| `/discovered` | `discovered.tsx` | `discovered/DiscoveredPage`: what an outside service knows and Fleet does not, what the owner linked, and what is ignored | `monitoring.ts` |
| `/settings/health` | `settings/health.tsx` | `machines/HealthLimitsForm` | `monitoring.ts` |
| `/domains/point` | `domains/point.tsx` | `domains/PointName`: a new name, or with `?record=` the entry of a record, then `PointReview` with what Fleet found there | `domains.ts` |
| `/guides`, `/guides/<name>` | `guides/index.tsx`, `guides/$guide.tsx` | `guides/GuideList`: search, and **Download all guides** as one Markdown file. `guides/GuideText` shows one guide, here and in the drawer of `GuideLink` | None |
| `/settings/general` (Settings > General) | `settings/general.tsx` | `general/GeneralPage`, for settings of the whole installation that belong to no single feature: `TimezoneLine`, `WorkLimitsCard`, and `ReservedNamesForm` | `general.ts` |
| `/settings/updates` | `settings/updates.tsx` | `updates/UpdatePage`, which follows an update with `useUpdateProgress` | `updates.ts`, and the route `update-progress.ts` |
| `/settings/backups` | `settings/backups.tsx` | `backups/BackupPage`: the list, and **Back up now** | `backups.ts` |
| `/settings/schedules` | `settings/schedules.tsx` | `schedules/SchedulesPage`: a card for each task (`ScheduleList`), changed in `ScheduleForm`. The tab Schedules of a machine shows the same cards. `schedules/OffNotice` is also on the dashboard | `schedules.ts` |
| `/settings/notifications` | `settings/notifications.tsx` | `notifications/NotificationsPage`: a `TargetCard` for each address, which the owner sees and edits, and the last 20 messages | `notifications.ts` |
| `/settings/integrations` | `settings/integrations.tsx` | `integrations/TailscaleForm`, `integrations/PorkbunForm`, `integrations/PulseForm` and `integrations/HeartbeatForm` | `integrations.ts`, `pulse.ts` |
| `/checks` | `checks.tsx` | `checks/ChecksPage`: what is open on every machine, the worst first, with **This is expected** and **Check now**. The tab Checks of a machine is `checks/MachineCheckList`, which also shows what is right. See "Checks" | `checks.ts` |
| `/settings/checks` | `settings/checks.tsx` | `checks/OutsideMachine`: the machine that looks from outside | `checks.ts` |
| `/settings/diagnostics` | `settings/diagnostics.tsx` | `diagnostics/DiagnosticsPage`: the graphs of `diagnostics/charts/`, and a table with how long tasks, jobs and steps took and waited. See "The graphs of Diagnostics". The filters are in the address of the page | `diagnostics.ts` |

`/settings` itself has no page, so its entry in the breadcrumb is plain text. Only pages in a group of the menu have a breadcrumb, and `AppShell.tsx` draws the entries of all of them. Two addresses are for programs: `/healthz` (`healthz.ts`) and `/update-progress`
(`update-progress.ts`).

- **The bell in the title bar** is on every page: `notifications/NotificationBell` with its panel, `NotificationPanel`. See "The panel Notifications".
- **Search and filters are in the address of the dashboard**, so they survive going back and can be a bookmark.
- **Every change answers with a `ChangeResult`.** `common/useChange` runs it, shows the problem or a message, and loads
  the data of the page again. A new message of success takes the place of the last one, so quick changes do not pile up.
- **Show a short message only with `notifications/useToast`,** never with `message` of antd: it also writes the message into the panel, and makes links of the pages that a problem names (see "A text that names a page" below). A warning or an error stays for 10 seconds or until a click.
- **When a job or one of its steps has ended, what was read before is old.** `jobs/JobFollower` is on every page and follows `fetchJobProgress`: each second while
  a job waits or runs, otherwise every 10 seconds for one that was started elsewhere. `src/functions/oldData.ts` then reads again what the page shows and marks the rest,
  also an answer that was still on its way. Steps count because a move changes the records long before its job ends. No page needs code of its own for this. One that
  follows a job itself calls `useNoticedJob`, so that the follower does not wait for its turn.
- **The loaders of the routes use `staleTime: Infinity`**, so a page that opens takes what was read before, except what is marked: that is read again first. `'static'` would
  give it too, and a form is filled from it and never again. A unit test looks for it. Nothing is removed, because a part of the open page that opens later, such as a field
  to edit, would leave the page empty until its data is there.
- **While a job waits or runs, a page that opens asks the follower once more first** (`noticeEnds`, called in `router.tsx`), for at most one second, because a step may have
  ended just now. A job that only waits makes nothing old. `defaultStaleReloadMode: 'blocking'` keeps the page before on the screen until the new one has its data.
- **A refusal reads everything again too**, so that the next form is filled from what is there now.
- **A form for a name or a record stays when that goes away**, with what was entered in it, and says that it cannot be saved. The dialog for a record is therefore in `OtherRecords` and not in the row. It does not stay
  when **Managed** is switched off for the last domain that the page shows.
- **When Fleet refuses a request that only reads** with 401 or 403, `connection/ConnectionNotice` says that the owner is not signed in any more, and `fetchFromFleet` sends no other for a minute.
  Fleet writes each refused request into its log, and a page can ask several times a second.
- **A form sends the values that it was filled from, not those of the list now.** The list is read again while the form is open, and an answer that
  was on its way when a step ended can still fill a form. Only the values from the beginning let the server see that something has changed since. See `filledFrom` in `PointName`, and the record that `OtherRecords` gives to `RecordDialog`.
- **A field of a machine is edited where it is shown.** See "Editing a field". Role, location and identifier change together in the drawer
  of `AssignMachine`, which always asks with old and new values. So does `ChangeHosting`, the drawer behind the pencil of "Hosting".
- **"What is it?" is about the hardware and "What is it for?" about the software.** The first is `machines/KindSelect` wherever a
  kind is chosen, with the hints of `machineKindHints`. What makes a machine a Proxmox node or a TrueNAS system is only its role: see "Kind
  is hardware, role is software" in `docs/data-model.md`. The role also decides which setup there is: a node has one of its own, and a TrueNAS system
  only the one with a temporary key. `findSetupExclusion` says so. The checks before a setup, an update, a fix and closing SSH ask it, and `findSystemProblemOf` does when a job is run again after the role was changed.
- **A name on the list of reserved names needs a confirmation** in the last step of "Add a machine", and only when the machine has an
  address. `checkName` gives the identifier that is reserved with it, so that the screen says before saving which one the machine
  gets. The server refuses the name without `usesReservedName`.
- **A change is refused when the machine has changed since the owner saw it.** The page sends the `updatedAt` that it showed, and
  what Fleet detects leaves that column alone. Only machines work like this. `dns_record.updated_at` changes with every reading, so the page Domains sends the values that it showed instead (`SeenRecord`, or `SeenValues`
  for a change outside Fleet), and the list of reserved names sends the text that it showed. **Manage in Fleet** sends only IDs, and the label of an address is not compared at all: the last one counts.
- **The server checks everything again**, also the identifier that the owner saw: `src/server/machines/labelRules.ts`.
- **Names, identifiers and locations** come through `src/functions/naming.ts` and `locations.ts`, and
  the search of all locations through `catalog.ts`. When there is no
  identifier or location to suggest, their answer has a sentence that says why, and the screens show it.
- **The lookup of an address only suggests.** The screen asks again with the place that the owner picked, and the server
  says whether the two disagree. A machine's product name can be compared too, but no screen sends it yet.
- **The machine that Fleet runs on** is registered from what the installer passes on: settings that start with
  `FLEET_CENTRAL_`, and `latest.json` of fleet-audit in `FLEET_AUDIT_DIRECTORY`. All are optional. The installer does not register it: the owner does, at `/machines/fleet-host`. Without them the owner
  types the name, and specs and addresses follow when the worker can read the file.

## Names of machines in DNS

`publishMachineNames(database, settings, { machineId, actor, signal })` in `src/server/dns/machineNames.ts` gives a machine its
names under `FLEET_BASE_DOMAIN`. **Fleet makes and follows these names only there.** What the owner does with a record on the page Domains is under
"Domains and their records". The step `dns` calls it: in the jobs that set up
a machine, and in `update_names`.

| Record | Value |
|---|---|
| A and AAAA for the name, such as `atlas.example.dev` | The primary public address of each family |
| CNAME for the identifier, such as `app01.nyc.example.dev` | The name |

| Answer | When | What a step does with it |
|---|---|---|
| `succeeded` with `lines` | The records are right. `lines` is empty when nothing changed | Log the lines |
| `skipped` with `note` | No keys, no base domain, a machine at home, SFTP storage, a network device, no public address, or a domain with `managed` off | End as skipped with the note |
| `failed` with `problem` and `lines` | A record is in the way or was changed outside Fleet, or Porkbun refused or is away | Log the lines, fail with the problem |

It throws only when `signal` is aborted, and for a fault in Fleet or its database.

1. It reads all records of the domain at Porkbun.
2. It settles changes that an earlier call sent and never saw the answer of. They are `pending` in `dns_change`.
3. `planRecords.ts` compares three things: what Fleet wants, what it saved, and what is there. One conflict, and nothing is changed.
   Steps 2 and 3 are decided by `planNames`, which writes nothing.
4. New and changed records come first, then the ones that are no longer needed go.

| Found | What happens |
|---|---|
| A record that Fleet does not keep for this machine, with another value | Conflict |
| The same with the right value | Left alone and never taken over |
| Fleet's record, changed outside, when the name is still needed | Conflict with both values. **The way out for the owner** is to change it back or delete it at Porkbun |
| The same, when the name is no longer needed | Left alone, with a line that says so |
| Fleet's record, deleted outside | Created again, with a line that says so. This overwrites nothing |
| Another TTL | Kept |
| The machine's primary address has the status `missing` | Its record stays as it is |

**The preview** (`previewMachineNames`, through `fetchNamesPreview` in `src/functions/dns.ts`) reads the records and calls the same
`planNames`. The job makes exactly the `change` of each `PlannedRecord`, and the preview shows the same list, so a new rule belongs in
`planRecords.ts` and nowhere else. In `tests/unit/machineNames.test.ts` every call of the job is compared with the preview before it.

- **The job does not get the plan that the owner saw.** It plans again, because a setup reads the addresses of the machine in between,
  and somebody can change a record at Porkbun. A record that Fleet did not make is then a conflict, and nothing is changed.
- **An address that only the setup finds adds a record that the list did not have,** such as the AAAA when only an IPv4 address was entered.
  The review says so in a sentence.
- It has 8 seconds. `unknown` means that Porkbun is away or slow, and `refused` that the job would fail too.
- `components/dns/NamesPreview` asks each time it opens, and never through the loader of a route. The query is `static`, because `useChange`
  waits for all others to load again, and the start of a setup would then wait for Porkbun.

**A new identifier** changes the names after it was saved. `assignMachine` queues the job `update_names` in the same transaction, only when
Fleet has made names for the machine (`keepsNames`): the first ones come from a setup. The new CNAME is made first, then the old one is
deleted. The old identifier stays in `identifier_history`. When the job fails, the identifier is changed and the names are not, and
**Run again** on the job goes on.

Never run two calls that read or change DNS at once: the second would settle the open changes of the first. Every such call in the worker is
inside `oneAtATime` (`src/server/dns/oneAtATime.ts`), which makes the next one wait. Only the preview is outside it, because it writes nothing.

Each record that Fleet creates gets a note at Porkbun, `Created by Fleet (<id of dns_record>)`, which is not served in DNS. In the code of DNS `note` always means this one. It is compared, but never saved: a reading throws it away. So give a text of the owner another name. By it Fleet knows a
record again when the answer with its ID was lost, and never mistakes one that the owner typed for its own.

## Domains and their records

**The pages read only the database.** The worker reads the domains at Porkbun, and makes every change there. `web` never does: it saves what the
owner decided, and queues a job.

| What | Where |
|---|---|
| **Managed**, the one place that says which domains Fleet may change | `domain.managed`, set by `setDomainManaged` in `src/server/dns/changeDomains.ts`. The domain of the machines is managed from its first use, because the installer asked for it. The access of the key at Porkbun is the outer limit |
| Reading: every 15 minutes (`domains_read`), and the job `read_domains` after **Read now** and after Managed was turned on | `readDomains` in `readDomains.ts` |
| What the page shows | `domainPages.ts`. It finds the machine of an address when the page is opened, so a machine that is added later is there at once |
| Changing records | The jobs `change_records` and `point_name`. Their first step calls `applyChanges` in `applyChanges.ts` |
| Whether a record can be beside the others | `findConflict.ts` |

**Findings.** `ShownRecord.finding` and `PointedName.findings` are codes, and `src/components/domains/findings.ts` has their words. Each record or name has a short text beside it. What that means is said once
for the page, above the names, with how many there are. So a new finding gets both texts, and never an alert for each record. A change outside Fleet also has a box at the record, because the owner chooses for each one, and comes first in its list.

**One page.** `readDomainList` gives all domains with their records and the history in one answer, and the browser limits it. `?domains=` holds the chosen domains with commas between them, and without it all are shown.
`?tab=` is the open tab. Everything on the page follows the choice, also the findings and the outdated addresses. A save that changed several domains is in the history once. The history has the newest
60 changes of each domain (`shownChangesOfDomain`), which the tab says below the list, and whether each can be undone is looked up every time, which takes most of the time of this answer.

**What History does not have.** It shows only rows of `dns_change`, and the tab Events of a machine only rows of `event` with that machine. An `event` without a machine is on no page. So Managed on or off, and
**Manage in Fleet** for a record whose address no machine has, are saved but shown nowhere.

**The tabs.** A name is one row, drawn by `NameItem.tsx`: its addresses with their machines, and the rest about an address in a tooltip (`TimedValue`). The other records are a table on a computer and a list on a phone, and the stylesheet
shows one of the two. NS and SOA are filtered out at first, and a line above says how many records are not shown. The filter keeps the types that are hidden, so a type that is new is shown. Each list has a search,
which finds rows with all of its words, and pages of 50 (`usePages`). `searchRecords.ts` lists the fields that each search looks in, so a new field is not found before it is there too. Searching, filtering and sorting come before the pages. `RecordType` has the color of each type, for all pages.

The table of the other records (`OtherRecords.tsx`) has a fixed layout: every column has a `width` except Value, which gets the rest, and below `narrowestTable` the table scrolls sideways. A new column takes its width from Value, so raise
`narrowestTable` with it. The list for phones is written out below the table and needs the field as well.

**A domain that is not managed** has only its name in Fleet. Its records are never asked for. Turning Managed off changes nothing at Porkbun: the records of others are
forgotten (one whose deletion has no answer yet stays until the next reading), and those of Fleet stay in the database for later.

**What a reading does with a record:**

| Record | What happens |
|---|---|
| Not made by Fleet (`owner` is `external`) | Follows Porkbun: added, changed and removed |
| Fleet's, the same as saved | Nothing. Another TTL is taken over |
| Fleet's, changed or deleted at Porkbun | The saved value stays, and `outside` gets the other one. One event says so, not one for each reading |
| Fleet's, and `outside` was set, but it is as saved again | `outside` is emptied, with an event |

**The owner chooses** (`settleOutsideChange`), and sends the record that the page showed. It is refused when anything of it is different by now.

- **Keep Porkbun's version** changes only the database. The machine is found again from the address. The name of a machine becomes a record that Fleet
  does not manage, because `publishMachineNames` would report it as a conflict for ever. One that was *deleted* comes back with the next setup of the machine, and the page says so.
- **Restore Fleet's version** queues `change_records`.

**An extra A or AAAA record of others** beside a name can be deleted from the page, one at a time (`deleteRecords`, with `mayDelete` in `findSeenRows`). That is the only change that Fleet makes to a record it does not manage, and the way out
when a name cannot be taken over (`findTakeOverProblem` in `takeOver.ts`). NS and SOA records never. **Undo** cannot put it back while the name has another address, and makes it a record of Fleet when it has none.

**Manage in Fleet** (`takeOverRecords`) makes a record of others Fleet's own, without a change at Porkbun. When one machine has all addresses of the name, the records follow it:
in the mode `primary` for a primary address, otherwise `specific`. NS and SOA are never taken over, nor a name with two A records, because Fleet points a name at one machine. An AAAA record joins the entry of its name when Fleet manages the A record.

**`applyChanges` never overwrites what the owner has not seen.** A job has a list of changes, each with `seen` (what was at Porkbun when the owner decided), `saved` (what Fleet had
saved then) and `after`.

1. It reads the records of each domain and settles changes that were cut off.
2. It checks all changes before the first one. When a record is neither `seen` nor `after`, the owner decided something else about it since (`saved`), or another record is in
   the way, nothing is changed. Neither is a new A or AAAA record made when the name has one in another entry, which would send visitors to two machines.
3. Before each change it reads the records again and compares once more. It changes, then creates, then deletes, so that a name is never without a record in between.
4. **The last decision of the owner counts** (`laterDecisions.ts`). A change is left out when a later save of the same name, or of the same other record, was made or waits for its turn. That is looked at before each change, and once more in the transaction that begins it, so a move that was cut off never
   runs over the one back, and its step ends as skipped with what it had changed already. The later save begins with what the earlier one left (`beginAfterEarlier`). For A and AAAA only a save of the whole name counts (`coversNames`): following
   a new address is no decision about where a name points. Deleting an extra address of others (`isForeign`) decides about that record only. Later means a higher place in the table `job`, and a job that is run again keeps the place of the first one. A job that stops says what it changed, what it did not, and which change got no answer (`describeProgress`). Pointing a name at where it is already is refused, except while a job would still move it.
5. A TTL that somebody changed at Porkbun stops a job only when the job changes the TTL too. Otherwise it is kept.
6. A change that is there already counts as done. So a job can run again at any time.
7. **An update of addresses** (`followsAddresses`) writes one only while it is still the one that the record of this machine must have (`findWantedAddress`). That is looked at when the job starts and in the transaction that begins each change. Otherwise the
   record is left out, and the step ends as skipped and says so. A name that was *pointed* gets the address that the owner saw before saving, also when the machine has another main one by then. The page shows the new address then, with the button to follow it.

A change that an earlier job sent without seeing the answer is written into the output of that job (`addToOutput`), not of the one that finds out. The names of a machine have no such job, so there the next `update_names` or setup says it. When a reading finds out, only the history and the events have it.

When a record was not as expected, the step reads the domains again, so that the page shows the difference, and fails. It says what this save had changed before, also in an earlier run, and what not (`describeProgress`).

### What the owner changes

Everything is in `src/server/dns/changeNames.ts`. Each function checks the input against what is saved now and queues one job: `point_name` when the save points one name at an address
(`pointsOneName` in `pointedName.ts`), otherwise `change_records`. All of them send the records as the page
showed them (`SeenRecord`), and are refused when one is something else by now or has a change outside that nobody decided about.

| What | Function |
|---|---|
| Point a name at a machine, and move it | `pointName`. `planPointing.ts` decides which records change |
| CNAME, ALIAS, TXT, MX, SRV and CAA | `saveOtherRecord`. The rules for each type are `contentPatterns` in `src/shared/domains.ts`. They count for the whole record, on purpose: an SRV record that was taken over with a name without a service, which no program finds, can only be saved with a valid name, also when just its port or TTL changes. It can be deleted as it is |
| Delete an entry or a record | `deleteRecords` |
| Undo | `undoSave`, for everything with the same `save_id` |
| Follow the new address of a machine | `listOutdatedRecords` and `updateAddresses` |

**Pointing a name.** The records are A and AAAA, never a CNAME, and share a `group_id`. The owner chooses the machine that runs the service. When that one has no address for the chosen reach, they
also choose the machine that visitors reach, such as one with the role `prx`: the records have its address (`machine_id`), and the first one is `runs_on_machine_id`. The address is `primary`, which follows
the machine, or one address of it.

A save has all records of the entry, also one that stays as it is, so that two saves from the same page can never leave the name at two machines. An alias that leads back to itself over others in the managed domains, wildcards too, is refused (`findAliasLoop`). That looks only at records that Fleet has read. An undo that would put a name back at two machines, or half on the internet and half on Tailscale only, as a move that was cut off had left it, is refused too (`findUndoProblem`).
With `coversNames` the job also stops when a record was added to the entry after it was queued (`listSiblings` in `siblings.ts`).

**The check before saving** is the job `check_service`, because `web` asks no machine for anything. It changes nothing, and its result is `checkResult` in the parameters of the job.

- It tries ports 80 and 443 of each new address. Then `askSite` asks the address for the site by name, whatever DNS says, and compares the status with the one of where the name points now.
- **An address of the machine that Fleet runs on is `unchecked`,** here and in `test_site`: Fleet asks from behind its firewall, so an answer does not show that visitors get one.
- A line is `passed`, `warning` or `unchecked`. **What nobody looked at is never `passed`**: the certificate on the new machine is always `unchecked`, because the check does not ask for it, and so is
  IPv6 when the Fleet host has none.
- **One line says whether Dokploy has the name on the machine** that the service runs on (`findDomainInDokploy`). It asks Dokploy at that moment, for at most 60 seconds and 300 services. A wildcard counts for the names below it, and a single name never for a wildcard. When a service or a server could not be read, the line is `unchecked` and never says that the name is missing.
- **The first line is the health of the machine,** from `readMonitoring` like on the dashboard, with the worst reason, and with why nobody knows whether it is online now, such as only old data. `healthy` is `passed`. `warning`, `at_risk`, `down`, `offline` and a machine that is not set up are a `warning`. `unknown` is `unchecked` and says why.
  When the service runs on another machine than the one that visitors reach, that one has a line too.
  These lines have `isAboutMachine`, because a healthy machine does not mean that Fleet looked at the service: the button then still says **Move without the check** when nothing else could be looked at.
- For a new name IPv4 and IPv6 are both chosen only when the service answered on both. An existing name keeps its families, as far as the new machine has them,
  but the AAAA record is not preselected when the service answered over IPv4 and not over IPv6. When IPv6 could not be checked it stays, with a warning, because removing it is a change that nobody asked for.
- A site that answers only without HTTPS gets a warning, and a redirect there does not count as working: it most likely leads to HTTPS.
- The owner can save in spite of a warning, and without waiting for the check.

**Undo** puts back `before` of each change that was made, as a new save, which can be undone too. `findUndoProblem` in `history.ts` says when that does not work: a record was changed again, something else has the
name by now, the answer of Porkbun is unknown, its records are still being changed, a job is undoing it already, a record of the name was added or moved
since, the machine has lost the address, or it is the name of a machine. The new save has the ID of the old one in `undoes`, and a job whose save was undone cannot be run again,
unless the undo ended before its first change.

**After the change** `point_name` goes on with two steps, which change nothing:

| Step | What it does |
|---|---|
| `wait_for_dns` | Asks the nameservers of the domain for A and AAAA, and 1.1.1.1, 8.8.8.8 and 9.9.9.9 only once each nameserver that is waited for had the change in two looks in a row, at least 5 seconds apart (see "Public DNS servers" in `docs/integrations.md`). It looks every 15 seconds, less often when nobody answers, until all give exactly the new addresses. That a type was removed is only asked at the nameservers of the domain. While the domain is not read yet after Managed was turned on, it waits for the reading. After 20 minutes it ends as skipped with what each still gives. Skipped at once when the domain has other nameservers, and outside production |
| `test_site` | Asks each new address for the site by name, as the check before saving does, and compares with the address before. Repeats that for 5 minutes, because a machine often gets its certificate only after DNS points at it, and then fails. So do HTTPS that is gone, a refusal (401, 403) where the site worked before, and one address that works beside one that does not; these three not after an undo. The same error at both addresses says nothing by itself, nor does a refusal where nothing worked before, and an address without a way there is "not checked": when no address says more, the step ends as skipped |

Both read what is saved now (`readPointedSave`), and are skipped when the name was changed again since.

**Every row of `dns_change` counts as a change of the record,** also one from `noteChange`, which adds a row without a request to Porkbun, and in `keepOutside` without a job:

- With a `save_id` it is an entry in History with its own **Undo**, unless `findUndoProblem` says no.
- `findLastMove` takes the newest row that succeeded. When that is no move, **Point back** at the name is gone.
- A newer row of another record of the same entry can stop an undo (`isChangedSince`), but only when that record leads to another machine or reach than the undo would restore. For the record itself the values are compared, not the rows.
- `beginAfterEarlier` takes the newest row for what the last save left. When no job has that save, a job that waits stops instead of going on from there.

So do not write something there that is not at Porkbun, such as a text of the owner, before these know it: `savedRecordSchema` (it drops fields that it does not know), `describeValue` (History would show the same before and after),
`findUndoProblem`, `findLastMove`, `DnsHistory` with its type `DnsSave`, and `applyChanges` with `beginAfterEarlier`, which compare only what Porkbun has. An `event` needs none of this.

**A move** is a save after which a record follows another machine (`readMove` in `history.ts`). `MovingNote` says before and after it that it moves visitors, not data. **Point back** is the undo of that save. It is
on the page of the job and, while it is possible, at the name (`PointedName.lastMove`). It works as soon as the records are changed, also while the job still waits. Pointing back is not offered as a move itself.

**A new address.** Nothing is saved about it: `listOutdatedRecords` compares each record of Fleet with the address that its machine has now. The page of the machine and the page Domains show the list with one button for all that are shown.

## Jobs

The contract is `src/shared/jobs.ts`: types of jobs, their steps, states, and what pages send and get.

Server functions for the pages, in `src/functions/jobs.ts`:

| Function | Method | Input | Answer |
|---|---|---|---|
| `fetchMachineAccess` | GET | `machineIdSchema` | `MachineAccess` or null |
| `startHostKeyReading` | POST | `startHostKeyReadingSchema` | `ChangeResult<{ jobId }>` |
| `startSetup` | POST | `startSetupSchema` | `ChangeResult<{ jobId }>` |
| `startLoginTest` | POST | `startSetupSchema` | `ChangeResult<{ jobId }>`. Tries the login of a setup and checks the machine |
| `fetchSetupPlan` | GET | `machineIdSchema` | `SetupPlan` or null: every step, with the reason when it will be skipped |
| `fetchNamesPreview`, in `dns.ts` | GET | `previewNamesSchema` | `NamesPreview`: what happens to the names in DNS. Asks Porkbun, so it can take seconds |
| `createJoinKey` | POST | `machineIdSchema` | `ChangeResult<JoinKey>`. Works once, for an hour. Never through a query, which would keep it |
| `findOnTailnet` | POST | `machineIdSchema` | `ChangeResult<TailnetMachine>`. Saves the Tailscale addresses of the machine |
| `fetchJob` | GET | `jobIdSchema` | `JobPage` or null |
| `fetchMachineJobs` | GET | `machineIdSchema` | `JobSummary[]`, newest first |
| `fetchJobLog` | GET | `readJobLogSchema` | `JobLog`: the lines after a cursor, at most `mostLogCharacters` and `mostLogLines` in one answer. `hasMore` says that the page has to ask again at once |
| `cancelJob` | POST | `jobIdSchema` | `ChangeResult` |
| `fetchPublicSsh`, in `publicSsh.ts` | GET | `machineIdSchema` | `PublicSsh`, or null for a machine that is not set up |
| `startLockdown`, in `publicSsh.ts` | POST | `startLockdownSchema` | `JobStarted` |
| `turnOffFirstLogin`, in `publicSsh.ts` | POST | `turnOffFirstLoginSchema` | `JobStarted` |
| `runJobAgain` | POST | `runJobAgainSchema` | `ChangeResult<{ jobId }>`. A new job when the old one had succeeded, else the same one |

- **Setting up a machine takes three jobs.** `read_host_key` reads the fingerprint without a login. The owner sees it, and
  sends it back with `startLoginTest` and then `startSetup`. The server does not insist on `test_login`. It leaves nothing on the machine, not even Fleet's key.
- **`JobPage.failureReason`** is a code from `failureReasons` for advice on a page. It is null when a failure has no code. The
  note of the step has the sentence.
- **The plan and the job skip the same steps:** both ask `findStepSkip` in `src/server/jobs/setupPlan.ts`. Its rules depend on
  settings and on what the owner entered, never on what the job finds out.
  Only what nobody knows before the first login is left to the job: a machine without a public address gets no names.
- **Tailscale SSH (`tailscale_ssh`) is only for the first login,** as root on port 22 of the tailnet address. Nothing is entered:
  the Tailscale policy decides. The fingerprint is confirmed as for every other login.
  - It is not in the database. `isTailscaleSsh` in `src/server/ssh/access.ts` knows it from address, port, user and kind of
    machine, and its row has the method `fleet_key`, which means that Fleet gets in without the owner.
  - The step `users` proves the login of the admin user on port 5822 and then puts the row on `untested`. Later jobs use the
    key, and do not need the rule in the policy.
  - Tailscale SSH stays on afterwards, for the owner.
  - The rule in the policy names only root, so the role `sshd` does not switch to the admin user while it runs over Tailscale
    SSH (`fleet_sshd_keeps_first_user`).
  - No other login is accepted for root on that port, and tailnet IPv6 addresses are not offered: the worker reaches only IPv4.
  - A Proxmox node never has it (`canUseTailscaleSsh`), because it takes port 22 of the tailnet address from the node.
  - A machine without an SSH server has only the host keys that Tailscale made. `keepHostKeys` copies them to `/etc/ssh` after the system was checked, so
    the SSH server that is installed later keeps the fingerprint.
- A step ends as `succeeded`, as `skipped` with a note, as `waiting`, or throws. Skipped never fails the job. A failure of one of the `optionalSteps` of a definition is saved as skipped, with the
  reason in `parameters.optionalStepProblems`, and the job goes on: `dokploy` and `pulse` in the setups. The page of the job says above the steps what it went on without (`withoutSteps`). After another failure the later
  steps stay `pending`, and running it again starts with the first step that has not succeeded. Skipped steps are tried
  again too.

- **A step that waits for something outside** returns `lookAgainIn(milliseconds, note)`. The step goes back to `pending`, the job goes back to the queue with `notBefore` in its parameters, and
  `claimJob` leaves it there until then. So it takes none of the three places, holds up no update, and goes on after a restart of the worker.
  **Jobs that look again share two places:** `claimJob` starts one that asks DNS servers only when no other does, and the same for one that asks a site. So any number of them leaves one place for other work, or two when only one kind waits.
  A look at DNS takes at most 6 seconds. `test_site` first goes back to the queue, to get the place of the sites, and before all others that wait (`lookAgainFirst`). It asks all addresses, HTTPS and HTTP at once, and an address with closed or silent ports only once,
  but a site that connects and says nothing can take 20 seconds. **The effect:** such a site delays the tests of other sites, never a look at DNS. While two setups run there is one place for everything, and it does delay that.
  The step is called again from its beginning, with the `startedAt` of the first time, so that it can limit the wait. Pages show such a job as running, and it can be cancelled.
  Only for a job without `begin`, `end` and a machine: those would run each time, and another job could take the machine in between.

| Part | Where |
|---|---|
| Queue, cancel, run again: what `web` does | `src/server/jobs/changeJobs.ts` |
| Claiming, and ending what a stopped worker left | `src/server/jobs/claimJob.ts` |
| Reading for the pages | `src/server/jobs/readJobs.ts` |
| Running the steps, saving output and result | `src/worker/runJob.ts`, `stepLog.ts` |
| What a step gets | `JobContext` in `src/worker/jobContext.ts` |
| Which function runs which step | `jobDefinitions` in `src/worker/jobDefinitions.ts`. The functions are in the folders of `src/worker/`, one for each subject. See "Job types and their steps" |
| Logging in with `ssh`, and explaining a failure | `src/worker/ssh.ts` |
| Running the roles, and turning Ansible's events into lines | `src/worker/ansible.ts` |
| Which steps are skipped, and the plan before the setup | `src/server/jobs/setupPlan.ts` |
| Joining the tailnet by hand, finding a machine there | `src/server/machines/tailnet.ts` |
| Ways into a machine, refused logins | `src/server/ssh/access.ts` |
| Fleet's keys, passwords that wait for a job | `src/server/ssh/fleetKeys.ts`, `src/server/secrets/` |

- **Cancel** sets the job to `cancelled` at once. The worker looks twice a second and stops the running step with
  everything that it started. Until then the machine is still taken and updates wait: `isHeldByWorker` in `runningJobs.ts`.
- **A worker that stops** marks its jobs as interrupted, or its next start does. The owner runs them again by hand. The output of the step says only that the worker stopped, and that Fleet goes on by itself when it does.
- **`change_records` and `point_name` go back into the queue instead** (`settleInterruptedJob` in `claimJob.ts`), because half of such a change can leave a name at two machines. Going on is safe: `applyChanges` settles
  what was sent, skips what is done and stops at anything the owner did not see. After 3 times (`timesContinued`), or more than an hour after it began, the job stays interrupted, in case it is what ends the worker, or the database is an old backup. A cancelled job stays cancelled.
- **Output** passes `hideSecrets` line by line before it is saved: values that the step gave to `protectSecret`, and
  anything that looks like a secret. The page asks for new output with a cursor.
- **Never give a whole log in one answer.** One step keeps up to 1 MB, and a page that the server renders holds its log
  several times over in memory. With 5 MB of output, 8 such pages at the same moment took `web` over its 512 MB, and the kernel ended it. Now
  the same 8 pages with a lookup of a location stay near 210 MB. `web` does not give memory back quickly, so 180 to 260 MB
  after a busy hour is normal. It has to stay there: 60,000 requests of pages that follow a job added nothing.
- **With a full disk** the end of a job is saved again and again until it works (`saveUntilItWorks`), because a job that
  stays `running` would block its machine and every update. The log says so once. When the worker stops before that, its
  next start marks the job as interrupted, and the output that waited is lost.

### Job types and their steps

`jobStepKeys` in `src/shared/jobs.ts` is one object with a list for each job type. The order in the list is the order of the steps. `jobDefinitions` has the functions
for each type, and `pnpm typecheck` fails when a key has none.

| Job type | Steps, in order | Functions |
|---|---|---|
| `read_host_key` | `read_host_key` | `readHostKey` in `src/worker/readHostKey.ts` |
| `test_login` | `test_login` | `testLogin` in `src/worker/testLogin.ts` |
| `set_up_machine`, the normal setup | `preflight`, `dns`, `base`, `users`, `tailscale`, `verify_tailnet`, `firewall`, `docker`, `logs`, `facts`, `lockdown`, `dokploy`, `pulse`, `finalize` | The object `work` in `src/worker/setUpMachine/index.ts` |
| `set_up_proxmox_node` | `preflight`, `proxmox_repositories`, `proxmox_clock`, `proxmox_users`, `tailscale`, `verify_tailnet`, `proxmox_ssh`, `proxmox_firewall`, `proxmox_api`, `dns`, `pulse`, `logs`, `facts`, `finalize` | The object `work` in `src/worker/setUpProxmoxNode/index.ts` |
| `install_pulse_agent` | `pulse` | `connectToPulse` in `src/worker/pulse/installPulseAgent.ts`, the same as in both setups |
| `preview_change` | `preview_change` | `lookAtMachine` in `src/worker/fixes/previewChange.ts`. Changes nothing. See "Fixes" |
| `fix_check`, `change_firewall` | The same name | `applyChange` in `src/worker/fixes/applyChange.ts` |
| `update_machines` | `update_machines` | `look` in `src/worker/updates/updateMachines.ts`. Looks again every 5 seconds until all machines are done |
| `install_updates` | `install_updates` | `install` in `src/worker/updates/installUpdates.ts`. See "The updates of a machine" |
| `apply_update_schedule` | `apply_update_schedule` | `apply` in `src/worker/updates/applyUpdateSchedule.ts`. Brings the schedule of the automatic updates to the machine |
| `restart_machine` | `restart_machine` | `restart` in `src/worker/updates/restartMachine.ts`, at once or in the window of the machine |
| `run_benchmark` | `run_benchmark` | `measure` in `src/worker/benchmarks/runBenchmark.ts`. Looks again every 30 seconds until no other machine is measured. See "Benchmarks" |
| `lock_down_machine` | `lockdown` | `lockDownMachine` in `src/worker/lockdown/closePublicSsh.ts`. In a setup the step of this name is `lockDownNewMachine`, in the same file |
| `turn_off_first_login` | `turn_off_first_login` | `turnOffFirstLogin` in `src/worker/lockdown/turnOffFirstLogin.ts` |
| `look_at_truenas` | `look_at_truenas` | `lookAtTrueNas` in `src/worker/trueNas/lookAtTrueNas.ts`. Changes nothing. See "The setup of a TrueNAS system" |
| `set_up_truenas` | `truenas_check`, `truenas_tailscale`, `truenas_user`, `truenas_pulse`, `truenas_logs`, `truenas_temporary_key` | `src/worker/trueNas/setUpTrueNas.ts` |
| `read_sftp_host_key` | `read_sftp_host_key` | `src/worker/sftp/readSftpHostKey.ts`. No login. See "SFTP storage" |
| `test_sftp_login` | `test_sftp_login` | `src/worker/sftp/testSftpLogin.ts`. Lists the folder and changes nothing |
| `test_dokploy_keys` | `test_dokploy_keys` | `src/worker/dokploy/testDokployKeys.ts`. Saves the keys only when both are right, and makes nothing in Dokploy. See "Dokploy" |
| `register_in_dokploy` | `dokploy` | `registerInDokploy` in `src/worker/dokploy/registerInDokploy.ts`, the same as in a setup |
| `send_logs` | `logs` | `sendLogs` in `src/worker/logServers/sendLogs.ts`. See "Sending logs" |
| `deploy_log_server`, `test_log_servers` | The same name | `deployLogServer.ts` and `testLogServers.ts` in the same folder |
| `issue_certificate`, `deliver_certificate`, `protect_private_name` | The same name | Not built, and nothing starts them. See "Certificates: the foundation" |
| `read_log_errors` | `read_log_errors` | `readLogErrors` in `src/worker/logs/readLogErrors.ts`. Belongs to no machine. See "Errors in the logs" |
| `update_names` | `dns` | `publishNames` in `src/worker/setUpMachine/index.ts` |
| `try_monitor` | `try_monitor` | `tryMonitor` in `src/worker/uptime/tryMonitor.ts`. Saves nothing but what it found |
| `check_service` | `check_service` | `checkService` in `src/worker/domains/checkService.ts` |
| `read_domains` | `read_domains` | `readAllDomains` in `src/worker/domains/records.ts` |
| `change_records` | `change_records` | `changeRecords` in the same file |
| `point_name` | `change_records`, `wait_for_dns`, `test_site` | `changeRecords`, and `waitForDns.ts` and `testSite.ts` in the same folder |

`update_machines` belongs to no machine: it starts a job `install_updates` for one machine after the other. See "The updates of several machines".

The last four belong to no machine (`isDomainJob`), so any number of them can be in the queue. `oneAtATime` makes those that ask Porkbun wait for each other.

The database has no list of job types or steps, so a new one needs no migration. See "Allowed values" in `docs/data-model.md`.

**A job keeps the steps that it was queued with.** `queueJob` writes one row of `job_step` for each key at that moment, and the worker runs these rows, not the list. So after an update that
added a step, **Run again** does this:

| The old job | What happens |
|---|---|
| Had succeeded | A new job with the steps of today, so the new step runs |
| Had failed, was cancelled or interrupted | The same job goes on with its old rows. The new step is not added, not run and not shown, and the job can still end as `succeeded`. Run it once more after that, which makes a new job |
| Has a step that no longer exists | That step fails with "There is no step ..." |
| A failed setup that was queued before `pulse` or `dokploy` came after `lockdown` | It runs that step before `lockdown`, as it was queued. A failure of it still goes on to `lockdown`, but cancelling the job during that step leaves public SSH open until it is run again |

### Running a command on a machine

A step is `(context: JobContext) => Promise<StepResult>`. `JobContext` has:

| Field | Is |
|---|---|
| `database`, `settings`, `job` | The database, the settings of the worker, and the row of the job. `job.machineId` can be null |
| `signal` | Aborted when the owner cancels the job or the worker stops. Give it to everything that waits |
| `directory` | A folder for this job only, removed when it ends |
| `log(text)` | Adds a line to the output of the step |
| `protectSecret(secret)` | Hides a value in every later line. Call it before the value is used |

The functions for a login are in `src/worker/ssh.ts` and `src/worker/setUpMachine/login.ts`:

| Function | Use |
|---|---|
| `openWayIn(context)` | Gives a `WayIn` (`access`, `files`, `sudoPassword`): the best login that Fleet has. Throws `StepFailure` when there is none. Most steps that log in after the first one begin with it. The lockdown uses `findTailnetAccess` instead, because only the login over the tailnet counts there |
| `readFromMachine(context, wayIn, command, input?)` | Runs a fixed command as the user of the login, with Fleet's key |
| `runAsRoot(context, wayIn, { script, loginWith?, timeoutMilliseconds? })` | Runs a fixed shell script as root, also when sudo asks for the password of the first login. When the user cannot become root, nothing of the script runs, the exit code is 0 all the same, and the output is only `sudo=missing`, `sudo=password` or `sudo=refused`. So look at the output |
| `proveAdminLogin(context, wayIn, { host, port })` | A new login as the admin user with sudo. Saves that way as `working` |
| `runOnMachine(context, access, files, { command, input?, loginWith, timeoutMilliseconds? })` | What the three above use. `files` come from `writeSshFiles(context, access)`, which refuses a fingerprint that was not confirmed for this job |
| `runSsh({ directory, signal }, access, files, { ... })` | The same command without a job, for a scheduled task. `auditAlone` wraps it for `fleet-audit`. `files` come from `writeKnownSshFiles`. It never throws for a failed login and changes nothing about the saved one |

- **Each call is a new connection,** and one attempt with one method.
- **Values go in through `input`,** never into `command` or `script`. Those are fixed texts.
- The answer is a `CommandResult`: `code`, `output`, `problems` (stderr) and `hasTimedOut`. The limit is 60 seconds unless `timeoutMilliseconds` says another.
- **As root in a job after the setup:** `readFromMachine` with a command that starts with `sudo -n`, as `readUndoState` does, or `runAsRoot`. The admin user needs no password for sudo.
- **For a role** use `runRoles(context, ...tags)`, or `runPlaybook` in `src/worker/ansible.ts` for another playbook or other variables.

**When a failure changes the saved login.** `runOnMachine` returns an exit code of the command itself, and the step decides what it means. It throws `StepFailure` when the login did not work, and first saves
why in `ssh_access.status`:

| What ssh said | Status | Counts as a refused login |
|---|---|---|
| The host key is another one | `host_key_changed` | No |
| The Tailscale policy refuses or asks for an approval, Tailscale SSH is off, or the password has expired | `refused` | No |
| Password or key refused | `refused` | Yes |
| Could not connect | `unreachable`, only when it was `working` | No |
| No answer within the time limit | Not changed | No |

**A command must never end with 255 itself:** ssh uses that code for its own failures, so Fleet would take it for a login that failed. With a password login the same is true for 5, which `sshpass` uses for a wrong password, and Fleet counts it as refused.

### Setting up a machine

Each step runs roles of `bootstrap/` by their tags, with the same `machine.yml` that works without Fleet. The image has a
copy in `/app/bootstrap`.

| Step | Does |
|---|---|
| `preflight` | Waits up to 10 minutes for the port (2 for Tailscale SSH), logs in, adds Fleet's key when the login was a password or the RSA key, checks the system. Changes nothing else, except the host keys of a machine without an SSH server. Then detects the machine, because `dns` needs its public addresses |
| `dns` | `publishMachineNames`. Skipped without the keys of Porkbun, at home, and without a public address |
| `base`, `firewall`, `docker` | The roles with these names |
| `users` | `user`, saves the login as the admin user on port 5822, `sshd`, then proves that login |
| `tailscale` | Asks Tailscale for a key that works once, joins, saves the tailnet addresses. Skipped without a Tailscale client, also on a machine that is on the tailnet already |
| `verify_tailnet` | Logs in over the tailnet. Later steps use that way |
| `facts` | Installs `fleet-audit` and detects the machine again, now with its full name on the tailnet |
| `finalize` | Makes the machine active |
| `lockdown` | Closes public SSH and restarts once. See "Closing public SSH". Skipped at home and without the tailnet |
| `pulse` | Installs the agent, or adds the Proxmox node to Pulse. Skipped until Pulse is connected to Fleet and Tailscale is set up. See "Pulse and traffic" |
| `logs` | Skipped without a log server. It is also skipped, with the reason, when it fails: a log server that is away must not keep public SSH open. See "Sending logs" |
| `dokploy` | Makes the machine a server of Dokploy. Skipped without its keys and without the tailnet. See "Dokploy" |

**A Proxmox node has its own job,** `set_up_proxmox_node`, with the playbook `proxmox.yml`. `setupJobTypeOf` chooses it by the main role of the
machine, and the pages start and show both in the same way. `defineSetup` in `setUpMachine/index.ts` has what they share.

| Step | Does |
|---|---|
| `preflight` | As above, but `checkNode` asks for Proxmox VE 9 with readable settings. Guests are no reason to stop |
| `proxmox_repositories`, `proxmox_clock`, `proxmox_users` | The roles with these names |
| `tailscale`, `verify_tailnet`, `dns`, `finalize` | As above |
| `proxmox_ssh`, `proxmox_firewall` | A new login over the tailnet, then the role over it. After the firewall the worker checks that 22, 5822 and 8006 of the node's public IPv4 addresses do not answer it. The firewall step also runs the SSH role again, because the owner may have used the console after a failure and a job does not repeat a step that succeeded |
| `proxmox_api` | Makes the account that can only look, see "Proxmox" in `docs/integrations.md` |
| `facts` | The role `audit`, then the hardware, storage and guests |

- **A role can skip itself.** A task that prints `Skipped: <reason>` makes the step `skipped` with that reason (`ansible.ts`).
- **`SetupPlan.warning`** is the sentence for the top of a review: what this setup changes, and for a node also what it does not.
- **The way in gets better during the setup:** first login, then the admin user on 5822, then the same over the tailnet.
  `findWayIn` picks the best one that worked, and then one that did not
  answer the last time. A login that the owner sends with **Run again** repeats the first step too, because only that one
  uses it.
- **The inventory is a file for one job,** made from the database. Every text in it is marked `!unsafe`, so Ansible never
  reads a template in it. Ansible gets no settings of the worker.
- **The login as the admin user is saved before `sshd` closes root,** because the job can be cut off at any moment after that. The
  role opens 5822 and closes root in one change. So when the step runs again and 5822 answers, it goes on as the admin user. When
  that port refuses the connection while the port of the first login answers, root is still open and it goes on as root. In every
  other case the SSH server can be down, or a firewall or a ban can hide the port, so the step waits up to 10 minutes for it and
  keeps the saved login. A first login that is not root is asked for again.
- **After two refused logins in 30 minutes** the owner must tick "Try anyway", because servers ban an address after a few.
  A step makes one attempt with one method.

### Closing public SSH

The step `lockdown` of a setup and the job `lock_down_machine` run the same function, `closePublicSsh` in
`src/worker/lockdown/`. What the role does on the machine, and how the undo works: "Role: lockdown" in `docs/bootstrap.md`.

1. An undo that is still armed, such as after a job that was cut off, runs first. Fleet waits for it, up to 20 minutes.
2. Two separate new logins over the tailnet, as the admin user on 5822, with sudo. If one fails, nothing is changed.
3. The role arms the undo on the machine, makes the change, tests it from the inside, and restarts if that is allowed.
4. A new login over the tailnet. The machine then says which addresses it has, on which ports SSH listens and which rules let it in, and Fleet asks each of those ports, 22 and 5822 on each public address. Only silence counts as closed.
5. `fleet-rollback confirm lockdown`, and a last look at whether the machine remembers it.

- **Nothing is confirmed when any of this fails,** when the job is cancelled or when the worker dies. After a failure Fleet
  waits for the undo and writes when it ran. After a cancel or a dead worker it cannot, so `explainCutOff` adds to the
  output what the machine will do.
- **An IPv6 address that the Fleet host has no route to** is not asked from outside. The lockdown can still be confirmed, because the rules on the machine let nothing in, but the
  page does not say "closed": see below.
- **After a failure the job looks for the machine everywhere** (`askFromAnywhere` in `undoState.ts`): its saved logins, then ports 5822 and 22 of each public address, as the
  admin user and with the host key of the job. A machine that joined the tailnet with a command has no saved login for a public address, and the job once searched 7 minutes for one whose
  SSH was open again. Nothing about these tries is saved as a login. After one refusal the job tries none of these addresses again, because all lead to the same SSH server. Another host
  key rules out only that port, because port 22 can belong to something else.
- **The restart** is part of a setup, except when the machine is active already, because then something may run there. In the
  job of its own it happens only if the owner has ticked it. Without it, nothing shows that Tailscale starts at boot.
- **Only a confirmation that Fleet sent makes the job succeed.** When someone else confirms on the machine and the proof of
  Fleet fails, the job fails and says that SSH is closed.
- **Who may be closed:** `findLockdownProblem` in `src/server/ssh/publicSsh.ts`. Not the Fleet host, not a Proxmox node (its setup closes SSH, and its page has no part about it) or
  a TrueNAS system (by the main role), not another kind that Fleet does not set up, and not a machine that Fleet never reached over the tailnet.
- **A machine at home keeps SSH on port 5822 for its home network.** `findHomeNetwork` in `src/server/machines/homeNetwork.ts` takes the network from the
  private IPv4 address that was detected on the machine: the primary one, or the only network there is. Nothing is stored for it. Every run of the roles
  gets it as `fleet_home_network` (`readVariables`), and the review of a setup and of this job show it. The owner chooses another one with **Make primary**.
  - While it is not known, the job is refused. A setup is refused only when the machine is locked down or Fleet does not know that it is not,
    because the role would take the rule away. The setup of a Proxmox node is never refused for it: none of its roles uses the network.
  - The owner confirms the network with `startLockdown`, and `job.parameters` keeps it. The job looks at the machine again
    before it changes anything, and stops when the network is another one by then, or when it cannot read the addresses.
  - Unless Fleet knows that the machine is open, the roles get the network of the last lockdown that succeeded and not the one detected since
    (`findNetworkForRoles`). Otherwise another setup would replace the rule after a change of the primary address.
    After a lockdown for another network that was cancelled, cut off or failed, a setup is refused until **Check it now** has succeeded.
  - So the rule does not follow when the home network changes later. **Check it now** on the page puts the new one in, after the owner has confirmed it.
  - Only an IPv4 network counts. SSH over IPv6 from the home network is closed with the rest.
- **Three things are called "locked down",** and they can differ. The documents use these names for them:

  | Name | What and where | Who writes it |
  |---|---|---|
  | **The mark** | `/etc/ansible/facts.d/fleet_lockdown.fact` on the machine, with `locked_down` and `confirmed_at`. The roles read it as `fleet_is_locked_down`, and `fleet-audit` reports it as `recovery.lockdown` | Only `fleet-rollback confirm lockdown`. An undo puts back what was there before, and removes the mark when the saved state cannot be used |
  | **The saved row** | The row `lockdown` of `snapshot` for the machine (`LockdownState` in `src/server/ssh/lockdownState.ts`): `isLockedDown`, `since`, and what the last check found. `fetched_at` is when Fleet learned it | The job, `applyDetection`, the daily look from outside, and the looks from outside of `full_check` and `quick_check`. The Fleet host has none, because its page reads `latest.json` |
  | **The page state** | `open`, `closed`, `closed_unseen` or `unknown`, made from the saved row at each request and never stored | `describeState` |

  `isLockedDown` in the saved row is also true from the start of a check until it ends, and after it when Fleet could not find out what the machine did, or a change stayed without the mark (`saveUnfinishedCheck`). `failure` then says why. `openPorts` has the ports that answered from outside, meanwhile or at the last look before, and the page then says `open`. Silence takes them away only when Fleet could log in at the same time, because otherwise it can come from the network of Fleet. When the machine has answered that it went back or is as before, the row says false. `mayHaveChanged` is false only when the job stopped before it changed anything. So it never means "closed" by itself. No row means that Fleet does not know.
  A Proxmox node never has the mark and never has a page state: `readPublicSsh` answers null. Its saved row says only `isLockedDown: false`, from the full audit in its setup, and nothing uses it.
- **The page has four states** (`describeState` in `publicSsh.ts`): `open`, `closed`, `closed_unseen` and `unknown`. "Closed" needs all of: a job that got to its end (`hasCheckFinished`), the mark on the machine, no port of SSH that Fleet does not expect, now or after the next start, no rule, loaded or saved,
  that lets SSH in, and silence from outside at every public address of the machine. `closed_unseen` is the same without the last one, and names the addresses. Only a timeout is silence: another error means that Fleet could not ask. Silence counts only at an address where each of the ports 22 and 5822 has answered Fleet before, also with a refusal, at the latest in the look right before the change. Otherwise the reason can be the network of the worker (a route that leads nowhere, a provider that drops port 22), and the address goes to `unprovenAddresses`. When a port last answered is in `snapshot` too, as `public_ssh_answers`, and outlives the state. A port that is silent before a lockdown, on a machine that is not locked down, loses its answer. A machine that was closed before Fleet first looked, or by an older version, stays `closed_unseen`, also after **Check it now**, until SSH was open once and is closed again. A port is asked up to three times before that counts, and the job reads the addresses of the machine first. `closed_unseen` is also the best state of the
  Fleet host, which cannot look at itself from outside, and of a machine at home without a public IPv6 address. A public address that Fleet has under another machine ends the job with its name, because Fleet does not look at it. Without an answer about the ports or the rules it is
  `unknown`. What was found, and what to do, is in `finding`. After a check that failed it is `unknown` or `open`, never closed, and `failure` keeps the reason until a job gets to its end. When it is closed, `finding` says what the last check covered, and that a restart was not checked when the audit on the machine is too old for that (`isRestartChecked`). A setup that reads the machine again can only make the state worse. The daily task `specs_refresh` asks 22 and 5822, and for the greeting of an SSH server each TCP port that UFW lets everybody reach (`publicPorts`, from the last check), on every
  public address of each machine whose saved row has `isLockedDown` (`lookAtLockedMachines` in `src/worker/lockdown/lookFromOutside.ts`), so it notices within a day that `fleet-restore-ssh` or `ufw disable` has opened SSH again. `quick_check` notices it within the hour, on fewer ports: see "Checks". The daily look logs in nowhere, does not see IPv6 without a route, and silence
  changes nothing. A refusal comes from a machine that the firewall lets it reach or from a firewall, and Fleet cannot tell which, so the state is `unknown` then. A job replaces the state with "a check has not ended" before its first login, so one that fails, is cancelled or cannot log in never leaves "closed".
- **Later checks from outside count too.** `readSilentAddresses` (`publicSshHistory.ts`) has the time of the last check in which both ports of an address were silent and the machine itself answered, if nothing has answered there since. A machine that is off is silent too. `describeState` uses it when it is newer than the lockdown, also for the Fleet host. Where both ports had answered before, the address counts as closed. Otherwise the page names the check and says that silence alone does not show that SSH is closed, and the state stays `closed_unseen`. The finding `ssh_public_ports` uses the same answers.
- **Whether a machine is closed** comes from the machine, never from the result of a job: the mark that the undo tool
  writes, also as `recovery.lockdown` in `fleet-audit`. Fleet keeps it in the saved row. While the job runs, that row says only that a check has not ended (`saveUnfinishedCheck`), so the
  page says "does not know" after a cut-off one. `full_check` logs in and reads it again every 6 hours, unless the owner changed that. The page shows when it was read, and
  **Check it now** starts the same job, which changes nothing on a closed machine, except the rule for a home network that has changed. For the Fleet host the page reads `latest.json` directly.

**`turn_off_first_login`** turns off a user that a setup began with. Fleet proves its login as the admin user, the machine
arms an undo that turns the user on again within 5 minutes, and only another login of Fleet stops it. Its deadline is a file, as for the undo tool, so neither a reload of systemd nor a restart moves it.
`listFirstLogins` finds the users in `ssh_access`. root is not among them: see `docs/security.md`.

### Before a setup starts

`/machines/<id>/setup`, opened with **Set up** on the page of a machine. The button is there when Fleet can set the machine
up, and always for a draft or a failed setup: the screens then say what is missing (`MachineAccess.problem`).

| Step | Component in `src/components/bootstrap/` | What happens |
|---|---|---|
| Connection | `ConnectionForm` | Address, port, user, and a password, Fleet's key or Tailscale SSH. Checked with the schemas of the contract |
| Connection, without SSH | `JoinTailnet` | The command for the provider's console, or for a machine at home. It starts here when `hosting` is `home` and the home has no gateway |
| Fingerprint | `FingerprintStep` | Follows the job `read_host_key` and shows the result |
| Login | `JobWait`, `JobFailure` | Follows the job `test_login`. A success opens the review by itself |
| Review | `ReviewStep` | Every step, what is skipped and why, each record in DNS (`dns/NamesPreview`), and what cannot be undone. Its button calls `startSetup` |

- **The texts of the review come from the server,** from `readSetupPlan`. A new step of the job needs a text there, and
  `pnpm typecheck` says so. `SetupPlan.warning` is optional and replaces the sentence about what can stop working, for a
  kind of machine whose setup changes other things.
- **A login is sent twice:** by **Continue** under the fingerprint, for the test, and by the button of the review. Both go through
  `useLoginStart`, which asks first after two refused logins. Until then a password is in the memory of the page. Leaving
  the page loses it, and coming back starts at the first step with the last address, port and user.
- **A changed fingerprint** is known from `previous` in `MachineAccess.ways`, with `elsewhere` when the known one is from another
  address or port, or from a login that a new setup has removed (`forgotten`). `hasWorked` tells a first contact from a fingerprint with which a login has worked. `previous` stays set until a
  login with the new one has worked, so reading again or loading the page again does not hide the warning.
- **What to do after a failure** is in `JobProgress.tsx`, by `failureReason`. No answer or a refused connection after refused logins
  can be a ban, and the commands that end it have the address in `fleetAddresses`. Over the tailnet the owner fills it in,
  because Fleet comes from another address there.
- **A machine that joins by hand** needs one command, which turns on Tailscale SSH. For a Proxmox node the command leaves it off.
- `findOnTailnet` then finds the machine, and the form opens with its address and "With Tailscale SSH, without a password or key", which fixes port 22 and
  root. When it cannot, the owner enters the address. One from before a reinstall may still be on the list.
- **Why Tailscale SSH fails** is in `src/worker/ssh.ts`: `tailscale_ssh_refused` (the page shows the rule for the policy),
  `tailscale_ssh_off`, `tailscale_ssh_blocked` (an install from before the exception in the firewall) and `not_on_tailnet`.
- Private addresses are not offered, because Fleet is outside those networks, except for a machine whose home has a gateway. `canConnectTo` in `ConnectionForm.tsx` is the rule.
- **A wrong address** is corrected in the form: **Use a different address** opens the `AddressForm` of the page of the machine, which saves
  it with `addMachineAddress`, and the form then chooses it. While a job waits, **Change the connection** stops the job first.
  An address that was added after the last try, also on the page of the machine, is the one that the form starts with (`newAddressId`),
  unless that try ended with a working login. A public one keeps the port and user of that try. One that is no longer on the machine is not offered, and can be entered again.
- **The form stays on the page while it is hidden,** so that a typed password is still there when the owner takes the offered address. Only
  joining the tailnet by hand starts a new form.
- **A public address that does not answer,** or whose job the owner stopped: the page offers the Tailscale address. It is the one
  of `suggestTailnetAddress`, which looks as `findOnTailnet` does but saves nothing before the owner agrees, or else one on the list,
  which can be from before a new installation.
- **Every other machine at home** needs no command once its home has a gateway (`MachineAccess.homeGateway`): the form then offers its address in the home network. See "Machines at home".

## Machines at home

Fleet is outside a home. One machine there, the home gateway, joins the tailnet, and Fleet reaches the private addresses of the same home through it. **A home is a location:** each has one gateway, so
two homes with the same private range never get mixed up, and two homes in one city need two locations.

| What | Where |
|---|---|
| How Fleet gets to an address | `findRoute` in `src/server/home/homeGateway.ts`: `direct`, through a `gateway`, or `blocked` with the reason |
| The route of a login | `Access.route`. `listAccess`, `readAccess` and `saveAccess` add it each time, so code that logs in (`runSsh`, `runPlaybook`, `auditAlone`) knows nothing about gateways |
| The connection | `src/worker/home/gatewayConnection.ts`: the option `ProxyCommand`, a probe of a port, and why the gateway fails |
| Ask the port of a login | `probeAccess(context, access)`, never `probePort(access.host, …)`: that would ask the private address from the Fleet host |
| The host key of a machine behind it | `readKeyThroughGateway`, because `ssh-keyscan` cannot go through another machine |

- **A private address of a home is never asked directly.** Without a usable gateway the route is `blocked`, and nothing connects.
- **The gateway must have been set up by Fleet.** Fleet goes through its own SSH server on port 5822 as the admin user, and not through Tailscale SSH. The reason is in `docs/security.md`, "The home gateway".
- **After a failure through a gateway, Fleet first asks the gateway itself.** When that fails, the step ends with `gateway_unavailable`, names the gateway, and changes nothing about the login of the machine behind it.
- When the setup has installed Tailscale, the login over the tailnet is preferred, as everywhere. Without it the machine stays behind the gateway.
- `ssh_access` does not say which gateway: the owner can choose another one at any time, and a saved one would be wrong then.
- A gateway that is the Fleet host itself makes the route `direct`.

**What answers over the network.** `network_read` (`src/worker/home/readNetwork.ts`) asks every network device, and every machine at home without a Tailscale address, which nothing else watches (`listWatchedDevices`). From the gateway of
its home it sends a ping and asks ports 443 and 80. One with a public address is asked from the worker, on 443, 80 and 22. The answer is the snapshot `network`, and "Network check" is one more source of the health status.

- **Silence is `down` only after an answer.** One that has never answered at this address is unknown. So is everything behind a gateway that does not answer.
- With **Always on** off it is "Offline", as every machine.
- The addresses go into the script through stdin, and names are nowhere in it.

**Open ports of a home.** `home_ports_check` (`src/worker/home/checkHomePorts.ts`) asks each gateway for its public IPv4 address with `tailscale netcheck`, connects from the worker to more than 100 ports, and asks for the address again. When it has changed, the
result is thrown away and it looks once more. The snapshot `home_ports` of the gateway has the ports and never the address. The same transaction calls `saveResults` for the check `exposure_home_ports` alone, which makes each port a finding of the gateway:
a warning when it was open at the first look (`isFromFirstLook`), because the owner can have opened it on purpose, and critical when it came later. Choosing a gateway asks for both tasks at once.

- **Only this task judges that check.** `checkKeys` in `saveResults.ts`, what a full check goes through, leaves it out, because an audit of the gateway says nothing about its home. **Check now** on a gateway asks for `home_ports_check` too, unless a home was looked at within the last hour.
- A known port that stays silent is asked once more in the same look, because one lost answer would end its finding and tell it again.
- A look that failed, also because the Fleet host had no way out, keeps the open findings and makes the check `unknown`. The home that Fleet itself is in is "not checked".
- A port that the owner accepted is asked at each look, and is forgotten when it is closed for more than 24 hours.
- A gateway that Fleet has not set up yet gets the snapshot and no findings, as it gets no other checks. Findings that it took over from the gateway before are still judged, so that they can end.
- **What was found and accepted belongs to the home, which is the location.** `leaveHome` (`src/server/home/homesWithoutGateway.ts`) puts it into the setting `homes_without_gateway` when the machine is no gateway there any more or moves away, and `startWatchingHome` gives it to the next gateway of that location. After 24 hours without a gateway it is forgotten, and the next look is a first one again. The Fleet host as gateway takes nothing over, because it cannot look at its own home, and the 24 hours run on.

## Reading and changing a machine

| What | Where |
|---|---|
| The fields that the owner edits: schema and limits | `machineDetailFields` and `machineDetailsSchema` in `src/shared/machines.ts` |
| Their names and how a value is written | `descriptions` in `src/shared/machineChanges.ts`. `detailLabel` gives the name |
| Read them | `readDetails` in `src/server/machines/readMachine.ts`. `readMachine` there adds what only the page shows |
| Save them | `saveMachine` in `src/functions/machines.ts`, then `updateMachine` in `src/server/machines/changeMachine.ts` |
| Change role, location and identifier | `saveAssignment`, then `assignMachine`, in the same two files. The question before it shows the names in DNS |
| Correct whether it is rented or at home | `saveHosting`, then `changeHosting` in `src/server/machines/changeHosting.ts`. When it is refused: "What each kind has, and where" in `docs/data-model.md` |
| Warn about a private address that another machine has | `useConfirmSameAddress`, which asks `fetchSameAddress`, on the screens that take an address |
| Read the dashboard | `fetchMachines`, then `listMachines` in `src/server/machines/listMachines.ts` |
| Read and write events | `src/server/events/events.ts` |
| Save what was detected | `applyDetection` in `src/server/detection/applyDetection.ts`. See "Detecting specs and addresses" |

- **`saveMachine` gets only the fields that change** (`changes`), and the page sends one at a time. `updateMachine` puts them
  over the saved ones, checks all of them together with `machineDetailsSchema`, and writes every field, in one
  transaction with the event. A field whose name in the schema
  is the name of a column in `machine` is saved without more code. One that lives elsewhere, such as `providerName`,
  `tags` and `additionalRoleCodes`, is taken out of `columns` there first.
- **An event stores text, not fields.** `event.message` has one line per changed field, `Label: old → new`, and
  `event.actor` has the login. Each value is cut after 120 characters, so the event is no copy of a long text.

### Detecting specs and addresses

```
fleet-audit on a machine -> JSON -> describeAudit (pure) -> applyDetection -> machine, machine_address, system_details, event
```

**`applyDetection(database, { machineId, audit, seenAt })`** is the only entrance for the output of `fleet-audit`, from any machine.
`audit` is the parsed JSON, and `seenAt` the moment of the answer, now if left out. It answers with a `ChangeResult`:

- `{ ok: true, changes, problems, foreignAddresses, areAddressesRead }`: `changes` are the lines of the event, and `problems` what could not be read or used, for a log.
  `foreignAddresses` are public ones that were not saved because Fleet has them under another machine. `areAddressesRead` says whether the saved IPv4 addresses are the ones that the machine has now.
- `{ ok: false, problem }`: the machine is gone, or the JSON is not from a `fleet-audit` that Fleet knows.

It opens its own transaction and is safe to repeat. It takes what is there of the sections `system`, `hardware`, `network`, `tailscale`,
`proxmox`, `ssh`, `firewall` and `recovery`. From the last three it uses only what public SSH needs. What it writes, and why, is under "What is detected" in `docs/data-model.md`.

For the Fleet host, `refreshCentralMachine` in `src/server/setup/centralFacts.ts` reads the file. This happens at registration
(`web`), after each start of the worker, and daily with the task `specs_refresh`. A file older than 3 hours, or from the future, is refused and the
task fails. After a start the worker tries again every 5 minutes until there is an answer. The same task looks up the reverse DNS names of all machines (beyond the spec, `DECISIONS.md` 104).

Another machine is read by `full_check`, and while it is set up: `detectMachine` in `src/worker/setUpMachine/detectMachine.ts` sends the program
through the SSH connection and runs it as root, so it needs nothing installed but Python. The reverse names of new addresses
follow within seconds, from the loop of the worker.

**What reads a machine again,** after its setup:

| What | When | Fields |
|---|---|---|
| `lock_down_machine`, which **Close public SSH** and **Check it now** start | At its start with `detectMachine`, and after the change with `expectNoOpening`. Both run the whole `fleet-audit` and call `applyDetection` | All under "What is detected" in `docs/data-model.md`, so also specs, disks, addresses and the name on the tailnet |
| A setup that runs again | In `preflight` and `facts`, and in `lockdown` | The same |
| `full_check` | Every 6 hours, and after each job that worked on the machine. Every machine of `listCheckedMachines` | The same. The whole answer is kept too: see "Monitoring: the foundation" |
| `quick_check` | Every hour | The sections `ssh` and `firewall`, `proxmox` of a node, and `recovery` of another machine. Saves the results of its two checks and what answered from outside on SSH ports, and no specs |
| `proxmox_refresh` | Every 5 minutes, only Proxmox nodes | Only the section `proxmox`: version, storage and guests |
| The file of the Fleet host | After each start of the worker, and daily with `specs_refresh` | The same as the first row, but no saved row for the lockdown |

The end of a first setup also reads the machine, for its expected state, and saves nothing else of it (`readNewMachine`). No button only reads the specs: **Check now** asks for `full_check`. `turn_off_first_login` does not read them itself, but `full_check` follows it. After `update_names` nothing is read.

### Reading Proxmox nodes

The task `proxmox_refresh` runs `readProxmoxNodes` (`src/worker/readProxmoxNodes.ts`) every 5 minutes. The first interval is in
`src/shared/schedules.ts`, and the row of `schedule` counts once it exists. It asks each machine with the main role `pve` that is `active`, all at the same time.

- **It runs `fleet-audit --section proxmox` over SSH,** with the best login that Fleet has, as `detectMachine` does. The read-only token could give
  the same, but then two programs would have to understand the settings of a guest, and Fleet would have to know the certificate of the panel.
- **A failure changes nothing about the login,** unlike in a job: `runSsh` and not `runOnMachine`. A node that restarts must not
  look like one that has to be set up again. The run becomes `failed`, and the log of `worker` names the node and the reason.
- After three intervals without a list of guests, so 15 minutes with the first schedule, the tab Guests says since when (`readOldestAcceptable`).

### The page of a machine

`MachinePage.tsx` has the title, the status, the buttons (`SetUpButton`, `AssignMachine`), and these tabs. Their order, and `isHidden`, which says which machine has which, are in the array `tabs` there. `machineTabNames` in `src/shared/pageReferences.ts` has the keys and names that the address may have:

| Tab | Component | Parts |
|---|---|---|
| Overview | `MachineOverview` in `MachineOverview.tsx` | Inventory, login command, Public SSH, Hardware, Notes. A Proxmox node also has the address of its panel on the tailnet and its storage (`ProxmoxStorage.tsx`) |
| TrueNAS | `trueNas/TrueNasTab.tsx` | Only for a TrueNAS system. See "TrueNAS" |
| Storage | `sftp/StorageTab.tsx` | Only for SFTP storage in use. See "SFTP storage" |
| Checks | `checks/MachineCheckList` | Every check of the machine, also what is right. See "Checks" |
| Updates | `machineUpdates/MachineUpdates.tsx` | What waits, the end of support, the schedule. Only for an active server. See "The updates of a machine" |
| Usage | `MachineUsage` | CPU, RAM, disk, alerts and traffic from Pulse. Only for a server. See "Pulse and traffic" |
| Costs and traffic | `MachineCosts` in `MachineOverview.tsx` | Costs, Network |
| Addresses | `AddressList.tsx` | One group for each scope. In it IPv4 first, then the primary one. The order comes from `readMachine` |
| Jobs | `jobs/JobList.tsx` | All jobs of the machine, newest first |
| Disks | `DiskList.tsx` | One entry for each disk, then one for each array, pool and volume group, then filesystems that belong to none of them. The words come from `describeStorage` in `src/server/machines/describeStorage.ts` |
| System | `system/SystemTab.tsx` | A search in all machines, what changed between two days, and the sections, each loaded when it is opened. All of it comes from `src/server/systemDetails/` and is made of the same names and facts |
| Firewall | `firewall/FirewallTab.tsx` | UFW, the rules and the listening ports, and the form for a rule. Only for an active server. See "Fixes" |
| Hardware | `hardware/HardwareTab.tsx` | Only for an active server. See "The health of the hardware" |
| Guests | `GuestList.tsx` | Only for a Proxmox node. Its virtual machines and containers. A row opens the details in place, and there is no page for a guest |
| Schedules | `schedules/ScheduleList` | The tasks of this machine. Hidden when it has none. See "The pages of schedules" |
| Events | `EventList` in `MachinePage.tsx` | The latest 100 |

**Public SSH** is a part of Overview, between the login command and Hardware: `PublicSsh` in `src/components/ssh/PublicSsh.tsx`. It shows the page state, what was found, and the users that can be turned off. Its data comes from
`fetchPublicSsh`, then `readPublicSsh` in `src/server/ssh/publicSsh.ts`. The part is missing when that answers null: for a Proxmox node, for what Fleet does not set up, and before the first setup.
The button is in `ClosePublicSsh.tsx`. It says **Check it now** when the page state is `closed` or `closed_unseen`, and else **Close public SSH**. Both open the same review and start the same job. For the Fleet host a command is there instead, only while the state is not closed. When `findLockdownProblem` gives a reason, that
reason is shown and there is no button.

**The open tab is in the address** (`?tab=disks`, `machineTabs.ts`), so a link can point to it and a reload stays there. Overview
links to Disks that way. A new tab needs its key and name in `machineTabNames` too.

On the Disks tab, what several disks hold together is shown with the group and not with each disk. A disk that belongs to a group as
a whole has no list of parts. The groups are sorted for this tab from the disks up (`sortGroups` in `describeStorage.ts`), because the stored section has them in an order that only serves to compare its versions. A member that is missing, or an array that is not running, is only stated there: it changes no status and raises no alert.

#### Editing a field

`EditableDetail.tsx` puts a pencil beside a value, and the input in its place after a click. All fields of
`machineDetailsSchema` use it, and `DetailInput.tsx` has the input for each. A value without a pencil is detected, calculated, or belongs to the
identifier. Empty fields are shown as `-` or `Unknown`, because without a place on the page they could not be filled.

| What | How |
|---|---|
| Keys | Enter saves and Escape cancels. An open list takes them first: Enter picks the highlighted entry, and Escape closes the list. In a long text Enter starts a new line and Ctrl+Enter saves. Then the pencil has the focus again |
| A value that is refused | The message of the schema, or of the server, is at the field. What was typed stays |
| Confirmed first | Only a change that also changes a second field, which the owner did not touch. Today that is `trafficUnmetered`, which empties the allowance. A single field saves at once |
| Changed elsewhere | The server refuses. The field shows the value that is there now, keeps what was typed, and a second save replaces it. When only another field was changed, it says that. When the page was refreshed in the meantime and this field is still the same, it is no conflict |
| Several at once | Each field is on its own. Saving one leaves what was typed in the others |

- **Numbers are typed into a text input,** `NumberInput` in `DetailInput.tsx`. Ant Design's `InputNumber` changes 40 to 31, reads `2,5` as
  25 and drops `5th`, all without a word. A text that is no number becomes NaN, which the schema refuses with a sentence.
- **Lists open above the input.** Below, they cover the buttons to save and cancel. One with several choices closes after each, because
  Enter would otherwise take its first entry.
- **An item of `Details` never moves to another row of the table,** because React would then drop a field that is being edited. So
  `ProDescriptions` gets one column, `styles.css` puts the rows beside each other, and items that can appear later come after the fields.
- While a field is edited, a rule in `styles.css` puts its label above it.
- **Fields that a kind does not have are not on its page,** and neither are tabs and sections without content for it. See "What each kind has,
  and where" in `docs/data-model.md`.
- **For a machine at home, and for every network device,** the provider, console, price, term, renewal date and traffic allowance are hidden while they are empty, with a
  button that shows them (`useRentalFields` in `MachineOverview.tsx`). They stay in the table and CSS hides their rows, because of the rule about rows above.

### The dashboard

The table and the cards for phones show the same rows of `listMachines`, and both are always in the page. CSS shows one
of them (`MachineTable.tsx`, from Tailwind's `md` up). A card has the name, identifier, status with its reasons,
purpose, roles, provider, location, CPU, RAM, disk, traffic, updates and when it was last seen, in that order (`MachineCards.tsx`). It cuts no text, so a long one
makes the card tall. Columns in `hiddenAtFirst` are off until the owner turns them on. The search looks at name,
identifier, purpose and `alsoSearched` (`machineFilters.ts`). The guests of a Proxmox node are no machines, and are only on the page of the node.

**The status with its reasons** comes from `describeStatus` in `src/server/machines/health.ts`, the one place with the rules of section 8 of the spec, in their order. It is pure: `readMonitoring`
(`monitoring.ts`) reads everything about all machines, or one, from the database and hands it over. The worker calls it too, and has no settings of the web process, so nothing in it may use `getWebSettings`. No page ever asks an outside service. A machine that is not `active` shows its lifecycle.

| Status | When |
|---|---|
| `at_risk` | A check has a critical finding. One that cannot run now keeps the finding that it had. `isDown` says that the machine is down too: both are shown, counted and found by the filter |
| `down` | Every service that knows something now says offline. When Pulse is stopped or not set up, Tailscale alone decides, and the other way round |
| `warning` | The services disagree, something of the list below, or a limit of Settings > Health limits is reached |
| `unknown` | No service is linked ("Not monitored yet"), all data is old, reading is switched off, or the service does not say |
| `healthy` | None of these |
| `offline` | Not in the spec's table. A machine with `always_on` false that is off: grey, no reasons besides that, and in none of the counts. Also with a critical finding, because nobody can reach it or repair it then |

- **"Old" is only what `readOldestAcceptable` says** for the poll, so a slower schedule makes nothing old too early. Old data never makes a machine down or healthy. It stays on the page with its age: "Outdated data" beside the numbers, `OldDataNotice` above the table, and one line for each service on the page of the machine.
- **Pulse and Tailscale are no alert before they have an access** (`isSetUp` in `serviceHealth.ts`). Saving one clears the old problem and asks for a poll at once (`readSoon`), so the dashboard never says "not set up" about one that is.
- **Two services disagree only when they were read at about the same time,** within 15 minutes. With a slow schedule for one of them the newer reading counts.
- **Disk and RAM are judged only from current data.** The end of a Tailscale key also from old data, because its date does not change by itself. Traffic comes from `traffic_period`; while the counting method is unknown, in and out count together.
- **Limits** are the setting `health_limits` (`healthLimits.ts`), at first 85% disk, 95% RAM, 80% traffic and 14 days for a key.
- **100 monitored machines with 1000 services** take about 170 ms for the whole page from the production build, of which the database takes about 20. `dashboard.spec.ts` fails above 500 ms, and the computers of GitHub are more than twice as slow.
- **Nearly all of that time is React writing the page,** and everything in a row is written twice for each machine, in the table and in the cards. So nothing that opens, such as a `Popover`, belongs in a row before it is used. `AppsText` makes its list with the first click.
- The dashboard, Discovered and the state of the services load again every 30 seconds (`refreshMilliseconds`).

`listWarnings` in `warnings.ts` finds what is wrong without any service:

- **SSH is open to the internet:** Fleet has closed it and the machine has gone back since, or a port of SSH has answered from outside after a job closed it or tried to.
  A new check takes the warning away when it gets to its end, or when it fails but could log in and then saw silence. A machine that was never closed has no warning, also when its first lockdown was undone and Fleet saw that. At home
  a machine that has gone back has none, because the router can still keep the internet away. The Fleet host never has one, because Fleet cannot look at it from outside.
- **The fingerprint of its SSH server has changed:** a login of a job, or a reading, met another key at an address that the machine still has. The look at a
  Proxmox node every 5 minutes does not save that, so there only a job finds it.

Both come from the database and are as old as the last job or daily look. The page of the machine has the details.
What else the app can show now is in other places:

| About | Where |
|---|---|
| One machine | On its page, in the part that it belongs to, such as `finding` under Public SSH |
| Fleet itself, on every page | A notice in `src/routes/__root.tsx`: `ConnectionNotice` and `DiskNotice` |
| Fleet itself, only on the dashboard | `UpdateNotice`, `OffNotice` for schedules that are off, and the alert for an unfinished setup in `src/routes/index.tsx` |

No notice is about a machine. Another warning about one belongs in `listWarnings`. Its text must be short, because the table shows it under the status.

### What runs on the machines

`src/server/services/` and the page `/services`, which the tab Services of a machine shows for one machine.

| Part | Where |
|---|---|
| Services of Dokploy | The poll `dokploy_read` (`src/worker/services/readDokploy.ts`) writes rows of `service`. The list comes each minute. Where a service runs, its names and its last deployment are asked once for a new one and then once an hour, at most 20 or a thirtieth of all in one run. One that gives no usable answer waits 10 minutes |
| Containers now | `readPulse` keeps them in `snapshot` under the key `containers`. Without them, or when they are older, the last check of the machine (`system_details`, section `containers`) counts |
| The two together | `listServices.ts`, when a page is read. Nothing about the live state is saved with the service, so it cannot be out of date by itself. Moments are written out only for the page Services: the dashboard only counts (`countApps`) |

- **Only whole names count.** Dokploy gives an application or a database as service of Swarm its `app_name`, and a Compose service as project. A container `shop-2` is never the app `shop`.
- **Without an answer the state is "Cannot tell", and never "Stopped".** A service without containers is stopped only when the list is complete and was made after the last deployment that Fleet knows of.
- **"Not managed by Dokploy" needs a complete and current answer of Dokploy,** and a machine of which Fleet knows which server of Dokploy it is. Otherwise the page says that it cannot tell.
- A row goes only when Fleet could read the whole list and the service is not in it. Rows are changed in place, because monitors and DNS records point at them.
- The setting `dokploy_reading` has what has no row: how much could not be read, how many wait for their place, and services on a server that is no machine in Fleet. Such a service keeps the row that it had before, and no page shows it. So ask `listDokployServices` for the services and not the table: it leaves those out, and gives none once the keys are removed. The page says each of them. The servers of Dokploy are matched like the devices of Pulse, and the others wait on Discovered.
- The containers of Dokploy, its Traefik and, on the Fleet host, of Fleet are in a line of their own, with what they use. Of other containers at most 500 for each machine are listed, and the number of the rest is given.
- CPU is in percent of the whole machine. When a container that runs gives no number, the sum says so.
- An app that Dokploy calls `error` is a warning of its machine (`serviceWarnings.ts`). One that does not run while Dokploy says `done` is shown and is no warning, because the owner can have stopped it.
- **Check now** is the full check of the machine, and is there only while Pulse does not show its containers.

### Finding the machine of a device

`readTailscale` in `src/worker/tasks/` runs every 5 minutes. In one transaction it links devices to machines, replaces the snapshots, and asks for `full_check` of a machine that is back online, also as another device, or that the owner has just linked. When
Tailscale gives no answer, one that Fleet cannot read, or an empty list, nothing changes. An empty list cannot be right, because the Fleet host is on it.

`planLinks` (`src/server/matching/planLinks.ts`) decides, without the database. A machine has at most one device, and the first rule that fits wins:

1. **A link that the owner made,** also while the device is gone.
2. **An address.** One device has an address of exactly one machine.
3. **An earlier link,** so that a new name on either side changes nothing.
4. **The name,** without regard to capitals, when exactly one device and one machine have it. Never for a device that somebody else shared or that is not approved, because its owner chose the name, and never for an ignored one.
5. **An earlier link to a device that is gone.** The snapshot then says `isRemoved`, and the machine has the warning "No longer on your tailnet".

- **After a new installation** Tailscale calls the machine `atlas-1`, because the old device still has the name. Fleet knows the new address when it has set the machine up, and links by it. Otherwise it never
  guesses: the device is on Discovered, with a hint and with `atlas` chosen already.
- **Everything else goes to Discovered** (`discovered_item`, page `/discovered`, `src/server/matching/discovered.ts`). Nothing becomes a machine by itself. **Add as a new machine** opens `/machines/new?discovered=<id>` with the name filled in, and
  links the two at the end. **Link** replaces the earlier link of that machine and its snapshot. **Ignore** can be undone, and lasts until the device has an address of a machine.
  The links of Fleet and of the owner are listed there too. Removing one of Fleet's ignores the device, or the next reading would link it by its name again; one that fits by address comes back.
- An item that is gone from the service leaves the list. One that is ignored stays, so that it does not come back.
- Pulse uses the same functions: `planLinks`, then `saveItems` in the transaction of its poll. A new service needs its label in `monitoringServices` (`src/shared/monitoring.ts`).

### A page that is open while Fleet restarts or is updated

The code for this is in `src/components/connection/`. Three things failed before, and the log had nothing about the first two:

| What the open page did | What it got |
|---|---|
| Any request while Fleet restarts | No answer, or 502 from Tailscale Serve |
| Load a page or part that it had not used yet, after an update | 404: the names of the files change with their content |
| Call a server function that was renamed or moved, after an update | 500: its address is made from its file and name |

- **Every build has a random id** (`vite.config.ts`). `server.ts` puts it into the header `x-fleet-build` of each page, server function and route, and `renderPage.tsx`
  into the page. When the two differ, `ConnectionNotice` loads the page again after a second. It is not part of the browser files, because
  a new name for all of them would then come with each build.
- **It does not do that while something would be lost:** text in a field, a change that is still running, or a component that called `useHeldPage`. Then it shows a
  notice with a button. **Call `useHeldPage` in a new form that keeps choices or earlier steps in its state,** because only typed text is noticed by itself.
- **Once for each build**, and for the error page once after each time that Fleet was away, otherwise at most once a minute (`reloadUnless`, in `sessionStorage`). When the page is still from another build after that, there is only the notice.
- **All server functions are sent through `fetchFromFleet`** (`serverFns.fetch` in `start.ts`). A `GET` waits until `/healthz` answers and is then
  repeated. Before a `POST` it asks `/healthz`, so a change that is made during a restart waits too. A `POST` whose answer was lost is **never sent again**,
  because it may have worked: the owner is told to look.
- **An answer with status 502, 503 or 504 and without the header** is not from Fleet. `/healthz` itself says 503 when the database is broken.
- **A missing file** is renamed in `renameMissingFile`. TanStack Router otherwise loads the page again at once, which ends on
  an empty page while Fleet is away. `src/web/main.ts` answers 404 without a page for everything in `/assets/` that is not there. A machine's page asks for 25 files, a browser without HTTP/2 sends six requests at a time, and the question to `/healthz` waits behind them.
- **The error page** loads itself again when Fleet is back, under the same rule, and not when the owner has gone to another page. It says that the reason is in the log only for what `errorMiddleware` wrote there. Failures in the browser are shown with their
  text and are not sent to the server.
- `useUpdateProgress` asks `/update-progress` by itself and does not use any of this.

### The first picture is the last one

A page must not move or change color while its scripts start: what the server sends has to look like the
page after that. `tests/end-to-end/reload.spec.ts` checks it, also with scripts off. The styles of Ant Design are not
the difficulty: `renderPage.tsx` sends all of them. The trouble is what components find out in the browser after the first
picture. This keeps both the same:

| Found out in the browser | Given to it, or replaced |
|---|---|
| ProLayout guesses a narrow screen on the server, starts with a narrow menu, and opens it with an animation. Everything beside it shrinks | `defaultCollapsed={false}` and `breakpoint="md"` in `AppShell.tsx`. Between 768 and 992 px the menu therefore starts open too |
| ProLayout selects and opens entries of the menu in an effect | `selectedKeys` and `openKeys` in `AppShell.tsx`, from the address. A new group in `navigation` needs nothing more |
| A sticky table is two tables, and the header gets the widths of the rows after they are measured | Every column in `MachineTable.tsx` has a `width`, and `scroll.x` is their sum. **A column without one makes the header jump** |
| The padding around a `PageContainer`, the color of an open group in the menu, and the line under an open tab, which antd can only place below the last row of tabs | Rules in `styles.css`, under "The next rules give the page" |
| The light edge of a table with hidden columns | Switched off in `styles.css`. In dark colors it was a white glow that appeared on each reload |
| ProLayout shows a menu button on a phone, and no title. The server sends the title for a computer | A button and a title of our own in `headerContentRender` of `AppShell.tsx`, which CSS shows on a phone. The ones of ProLayout are hidden there |
| antd measures the tabs, hides those that do not fit behind a button, and scrolls to the open one | Tabs go to the next line instead, with a rule in `styles.css`. All of them are then always in sight, at every width and with every font, and antd finds nothing to hide or to scroll. On a phone the rows are closer together |
| The height of a text area with `autoSize` | Also give it `rows`, with the number of lines that its text has |

- Ant Design adds its four elements with variables a second time when the scripts start, because the server and the browser
  number them differently. Their text is the same, so nothing changes. An element that is **removed** is a sign of a
  difference.
- **Leave the menu uncontrolled** (`defaultCollapsed`, and `onCollapse` as ProLayout passes it on). With `collapsed` from a state of our own the
  menu opens for a moment at each load on a phone. It then keeps the focus, and the browser draws a line around the whole page, white in dark colors.

## Monitoring: the foundation

Phase 3 was built in packages on top of this, and all of them are built. This section says how the parts work together, and then where each package has its work.

### When a machine has its turn

`findDueTasks` (`src/server/schedules/schedules.ts`) goes through every task and place each second and reads the tables again, so a change works at
once. The arithmetic is in `timing.ts` beside it.

- **Which row counts:** the machine's own, or else the default (`machine_id` null). An own row that is off wins too.
- **Which machines:** `listCheckedMachines` in `src/server/machines/checkedMachines.ts`: active, not `record`, and not of a kind that Fleet never logs in to. The Fleet host always.
- **Spread:** an interval of a machine runs on a fixed grid, moved by a share of the interval that comes from a hash of the task and the machine's ID
  (`spreadOf`). So machines do not start together, also not after a restart, and an extra run in between moves nothing. With a window, the share is
  that of the window. After a run in its window, the window and not the grid says on which day an interval of whole days comes next, and a shorter interval waits for at least half of
  itself (`findNextRun`). Otherwise a run that started late could come twice in one night or not at all. Today only a call of the server function makes an interval with a window: the pages and the defaults use a cron expression for it.
- **A `cron_expression` without a window is exact,** so all machines without a row of their own start then, 4 at once.
- **A window** is from `window_start` to `window_end`, minutes after midnight in UTC, also over midnight. A task never starts outside it. A missed run waits for the next one, and with a
  `cron_expression` for the next one of the right day (`findDueRun`): a restart planned for Sunday never comes on Monday.
- **Every `cron_expression` counts from its last change** (`countFrom`), so switching it on catches nothing up. After a change, half of the task's minimum must have passed since its last run: a daily summary that is moved from 08:00 to 09:00 comes no second time on that day. It is `updated_at` that
  counts: any other change of the row does the same. A machine that goes back to the default has lost its row, so a run of the default that it missed starts at once, and the preview says so. An interval counts from the last run, so a shorter one can be due at once.
- **Clocks:** everything here is in UTC, which has no summer time. So no run is left out or comes twice when the clocks change: see "The timezone".
- **`requestTask`** adds a row to `task_request`. That run ignores the schedule and the window, also when the schedule is off. Asking twice before it starts gives one run. Asking
  during a run gives another one. An audit that is thrown away because of a job, or cut off by a stop of the worker, asks for itself again. One that ended with a crash of the worker does not, or it could crash it for ever.
- **After Fleet was off,** each machine is read at once and then at its own place on the grid, which can be soon after.
- **`isKeptByMachine`** is for a schedule that the machine follows by itself (`automatic_updates`): the worker never runs it. **`needsWindow`** is for one that only works inside its window: it has no **Run now**, and cannot be saved without a beginning and an end.
- **A task with `integration` is a poll.** How the last one went is in `integration_state`, and how long they took in `poll_hour`, one row for each hour. Never in `schedule_run`, which would grow by 2,880 rows a day. See "The times of polls". `enabled` there switches it off too, also for `requestTask`. When the clock was set back, it runs at once. The log has a failure only when its text changes.

**Never write a limit for "old data" yourself.** `readOldestAcceptable(database, taskKey, machineId)` gives it from the schedule that counts, as three times the longest pause, and null when it is off.
`oldestAcceptable(seconds)` in `src/shared/schedules.ts` is for what has no row in `schedule`.

### The audit of a machine

`full_check` runs `readMachine` (`src/worker/readMachine/readMachine.ts`):

1. `runDueTasks` starts it only when no job works on the machine and fewer machines are being worked on than the owner allows, at first 4. Otherwise it stays due.
2. `auditAlone` sends the program over SSH and runs it as root. The copy in `/usr/local/sbin` is never used, because whoever has the machine can change it. The Fleet host is read from
   `latest.json` of its own timer: Fleet does not log in to itself.
3. In one transaction: when a job worked on the machine since the start, the answer is thrown away and the run is `skipped`, because it can show half a change. Otherwise
   the whole answer goes to `snapshot` (`fleet_audit`), the specs and addresses to where `applyDetection` puts them, and each **reader** takes its part.
4. An answer of more than 16 MB is cut off and counts as a failure (`runCommand`), because the machine decides what it sends. After a failure nothing of this changes, also not the saved login. Only `fail` of the readers is called, and the run is `failed`.

**A reader** is an `AuditReader` (`auditReader.ts`): `read` gets the machine, the parsed audit and its time, `fail` the reason. Both are synchronous and in that transaction. One that
throws loses only its own changes, and the log names it. The run still counts as `succeeded`.

`readAuditCheck(audit, 'firewall.ufw_rules')` in `src/shared/audit.ts` is how to read the audit. It gives `known`, `partial`, `unknown` (the machine could not tell), `absent` (this machine has none) or `missing` (this
`fleet-audit` is too old). Never take the last three for "nothing found". The checks that came with 1.7.0 are `laterChecks` there.

A job that worked on a machine asks for `full_check` when it ends, also when it failed (`src/worker/checkAfterJob.ts`), except those in `harmlessTypes` there, which change nothing on the machine.
So after a fix the other findings that the same change put right go too. That takes about half a minute, and up to a minute until it is seen, and the check waits while another job works on the machine, also a preview. Until then such a finding is still listed, and its preview shows nothing to change and says so.

### Limits and measured times

`readWorkLimits` (`src/server/workLimits.ts`) gives how many machines and how many jobs may be worked on at once. The worker reads it before it starts something, so a change
holds from the next second. What runs already is not stopped. The bounds are in `src/shared/diagnostics.ts` and come from the memory of `worker`, 1 GB in `compose.yaml`: about 150 MB for each job with
Ansible and an estimated 10 MB for each login. A machine gets one login from its tasks, and a Proxmox node a second one from `proxmox_refresh`, so the limits of its SSH server play no part. `proxmox_refresh` reads all nodes at once and does not count against the limit. Fewer than two jobs is refused, because one long setup would hold up all others.

What is measured, in `schedule_run.timings` (`RunTimings`), for every task that is no poll:

- **Waits.** Each time that the loop leaves a due task for later, `noteWait` (`src/worker/waits.ts`) keeps the reason in memory. `takeWaits` gives the sum of each reason and of all at the start. Never take `started_at - due_at` for
  the wait: `due_at` can be weeks ago for a new machine or for a schedule that was off. Time in which the worker did not look counts as `fleet` (stopped, updating, disk full, or busy with a task in the loop), and time in which it looked and the task was not due
  counts as nothing. The first run of a task on a machine counts only from when the worker saw it. `window` is for an interval with a window: a cron expression with a window gives up a run that missed it. A restart of the worker forgets the reasons, and the time before it becomes `fleet`.
- **Reads.** `auditAlone` adds an entry to `reads` for each login: until the first output, the program itself, and the size of the answer. An `echo` before the program marks the end of the login.
  `withGateway` does the same for each command on a home gateway. A task that logs in some other way can add an entry to `reads` of its `MachineReading`, or to the fourth argument of a `FleetTask`. **Only numbers and the ID of the machine**, never what a machine wrote.
- **Cut off.** `isCutOff` when Fleet was stopped during the run. Its end is then the next start of the worker, so the page leaves it out of the times and the failures.

Of a job, `queued_at` was added for the wait. **Run again** uses the row of the job again, so a job counts once, with its last try, and a failure before that is no longer counted.

`readDiagnostics` (`src/server/diagnostics/`) counts all rows of the period in one pass. With 100 machines and 90 days (286,560 runs, 3,000 setups with 60 kB of output for each step) it took, on a workstation, about
190 ms for 30 days of tasks, 120 ms for 30 days of steps and 20 ms for one day of tasks. The two indexes and the plus before `task_key` are what makes that so: SQLite has no statistics here, and takes the wrong index without it.

### The graphs of Diagnostics

One choice of the period (24 hours, 7, 30 or 90 days) counts for the graphs and the table. 90 is as long as `schedule_run` is kept. The other filters are below the graphs and count only for the table, so the graphs
are always about all machines. A press on a bar sets the view and the work of the table, and takes its machine away, so that both are about the same runs.

| Graph | From | What it shows |
|---|---|---|
| **Where the time goes** | `readWorkTimes` | The sum of the durations of each task and type of job, failed runs apart, the first ten and the rest as one. The same numbers as the column Total time |
| **Longest typical run** | `readWorkTimes`, in the same pass | The median and the 95% of the runs that succeeded, the first ten. The table also counts failed runs in its median. One with fewer than three runs is listed and dashed |
| **Running at once** | `readRunningAtOnce` | How much ran and waited at the same moment, for each of the two limits. The highest number of each part is a level line with nothing between two parts, because work in every hour otherwise filled the whole graph |
| **Duration over time**, above the runs of a row | `readRunPoints` | Each run as a point, with its wait below |
| **Duration over time** of a poll, in place of its runs | `readPollPoints` | The median, the slowest run and the slowest failed one of each hour, or of 2 or 6 hours in the two longer periods |

What the stored data cannot show, and the page says:

- **Polls** have only the sums of each hour. So there is no list of their runs, their waits are not known, and their median and 95% are at most 6% off, marked with ≈. They count from the first hour that began in the period, and the page says since when they are counted at all. They are tasks of Fleet itself and take no place under a limit, so they are not in **Running at once**.
- **Jobs that pause** (`hasJobPaused`): one that looks again later leaves its place, and only its first start and its end are kept. So they have no total and no typical run, and do not count as running. That is every benchmark, each name that is pointed, each update of several
  machines and some restarts. Their times in the columns under Duration include the pauses.
- **Interrupted runs** have the next start of the worker as their end when it was killed, and nothing tells that from a stop in good order. So they count as running only at their start, and in no time.
- **Waiting of a task** is only the part of `timings.waits.limit`, because no other reason goes away with a higher limit. Only its sum is kept, so it is drawn right before the start. When the task also waited for another task or a job on its machine, the wait for a place can have been earlier. What waits now is only in the memory of the worker.
- **Waiting of a job** is all its time in the queue from 3 seconds on, because its reason is not kept.
- **The line of a limit** is the limit of now. After a change in the period, how long it was reached counts from that change.
- **The time before the first record** is empty and not zero. So is the waiting before the first version that measured it.
- Runs go away with their machine, and a job that was run again has only its last try.

The period is cut into about 300 parts (5 minutes, 30 minutes, 2 hours or 6 hours: `partMilliseconds`), one for each pixel of a phone. Each has the **highest** number of its time, because an average would hide that a limit was reached for some seconds. The average is drawn in it in full color, because with work in every part the highest alone looks as if the limit were always reached. `countAtOnce` goes through all starts
and ends in order. What ends at the moment when something else starts does not count beside it. A row with more than 500 runs shows for each part only the slowest run, the slowest failed one and the longest wait, so that it still covers the whole period.

The graphs are our own SVG and HTML: `TimeChart` and `chartScale.ts` in `src/components/common/` for values over time, `RankingChart` for bars. The drawing is stretched to its room, so text, points and marks are HTML over it. Each has its summary in words, and the arrow keys
move through the values. The times of the axis come from `readTimeAxis`.

**Hand over many rows as lists, and only from the index.** `listOf` lets SQLite make one JSON text of a column, grouped by the task. To read a quarter of a million rows one by one took twice as long.
`schedule_run_times_index` has every column that is counted and the three values in `timings`, so no row is read. Two things keep it that way: write the values as in the index (`timings ->> '$.waited'`), and never with `json_extract`, which
`json_group_array` does not take from an index. `EXPLAIN QUERY PLAN` does not show the difference, only a measurement does. `drizzle-kit` breaks an expression with a comma in an index. The table reads one kind of work after the other, because `web` has 512 MB:
90 days of 100 machines with a row for each (575,706 runs) needed about 145 MB more with a heap of 256 MB.

With 50 machines, the first schedules, two SFTP storages and 90 days (331,275 runs, 3,000 jobs, 15,124 hours of polls), on a workstation with a load of 8 to 10 on 32 cores, the median of three rounds of nine in ms:

| | 24 hours | 7 days | 30 days | 90 days |
|---|---|---|---|---|
| Totals and typical runs | 4 | 12 | 42 | 129 |
| Running at once | 27 | 35 | 62 | 128 |
| The runs of `quick_check` on all machines | 3 | 7 | 23 | 67 |
| The hours of `pulse_read` | 1 | 4 | 7 | 14 |
| The table of all tasks | 3 | 14 | 63 | 195 |
| The same with a row for each machine | 4 | 18 | 80 | 244 |

Before that index, the same table took 620 ms for 90 days. While another choice is read, the page keeps the old numbers under a spinner. When that fails, it shows a toast and keeps them. The window with the runs of one row has nothing older to show, so there the problem stays in the window.

### The times of polls

`measurePoll` (`src/worker/pollRecord.ts`) goes around each poll and adds its time to a sum in memory. Once a minute, and when the worker stops, `savePollRecord` adds these sums to `poll_hour` in one transaction
(`savePollHours`), and then forgets them. So:

- **A poll waits for no write of its own.** Measured with a poll that does nothing: 0.19 ms before and about 0.01 ms more with the record, of which the record itself is 0.002 ms. One saving for seven polls takes 1.3 ms, once a minute, and seldom up to 18 ms.
- **A crash loses at most the last minute,** and a stop in good order nothing, unless the database cannot be written at that moment.
- **While the database cannot be written, such as on a full disk,** the sums stay in memory and are tried again each minute, with one line in the log. No work starts on a full disk, so they hardly grow. For any other reason the memory holds 2,000 hours of single polls, about eight days of all ten, and then drops the oldest. A worker that stops or crashes before it could save loses all that it still held: it tries once at the end and does not wait. `web` reads `poll_hour` from its copy on a full disk, without what the worker still holds.
- **Nothing counts twice.** All rows are saved or none, and no poll can end between the saving and the forgetting, because both are synchronous.
- **The time of a poll includes a stall of Fleet,** because all of the worker shares one thread. While another process locked the database for 5 seconds, a poll of 50 ms was recorded with 5 s. So a single slow run says little, and the median more.
- A poll whose service is not set up counts as a run without a time. A task says so with `skipped`, or with `isNotSetUp` when that is no problem to show, as for TrueNAS without an API key.
- After the clock was set back, hours that lie ahead are left out until they have come.
- A run belongs to the hour in UTC in which it **started**, also when it ends in the next.

**The durations are counted in buckets** (`src/server/diagnostics/durationBuckets.ts`), eight for each doubling, so each is 9% wide. Its middle stands for all in it, so a median or 95% is about 4% off, and at most 6% for a few milliseconds, which are rounded. The sums, the numbers of runs and the slowest run are exact.

Ten polls make at most 10 x 24 x 90 = 21,600 rows in 90 days, about 7 MB with the indexes. All are tasks of Fleet itself, so the number of machines does not matter. `removeOldRuns` removes older ones.

### The updates of a machine

The tab **Updates** (`src/components/machineUpdates/`) shows `update_state`, which `readers/updates.ts` fills from each audit. The rules are in `src/server/updatesOfMachines/`.

- **Never "zero" without proof.** A count is null when the machine could not list its updates. With package lists older than 3 days, or of unknown age, the page says that it cannot say what waits.
- **The page Updates** (`/updates`, `listMachineUpdates`) reads `update_state` of all machines in one query, and no audit. `judgeUrgency` has the days of the table "Warnings" in section 6 of the spec, and is the only place on this page that
  judges. A package that automatic updates leave out, such as Docker, or that is held counts as late after 7 days and not after 2, because nothing should have installed it. Waiting times end at the last look, so a machine that does not answer becomes `unknown` and not
  critical. `unknown` is also one without a known end of support or need for a restart. It comes before those where updates only wait. A machine that may be switched off, and is, is `offline` without reasons.
  A row leads to the tab of its machine, and updates start here for all chosen machines: see "The updates of several machines". 101 machines with 60 packages each take about 110 ms for the whole page from the production build. `updatesPage.spec.ts` fails above 500 ms.
  A list never asks the database once per machine: making a query costs far more than running it. `readAutomaticStates`, `readUpdatesProblems` and
  `readSchedules` read for all machines at once, by the same rules as their counterparts for one machine. `queriesPerPage.test.ts` counts the queries.
- **`countSecurityUpdates`** decides for the page and for the line on the dashboard (`UpdatesCount`) whether a count can be trusted: null for a zero from old lists.
- **`findUpdatesProblem`** says why Fleet changes nothing: the Fleet host and a Proxmox node only get commands to copy. Each job asks it again when it starts.
- **`data/os-support.json`** has the end of support of each system, with sources. `checkedOn` is when somebody compared all dates. After 183 days the page says that they can be out of date. Compare them for each release.
  For Debian the end is that of LTS, whose updates come from the same source.
- **The schedule** `automatic_updates` is kept by the machine. `readWantedUpdates` turns the row into what the role gets: an interval means the time of the system, `M H * * *` that time, and a window or a time of the
  default row is spread over the machines. Any other expression, such as weekly, is refused (`isDaily`). A machine that asks for exactly the time of the default keeps a row of its own (`isExactTime`), because the default is spread. `findTargetProblem` refuses the task on a machine whose updates Fleet may not change, and its tab Schedules does not show it. `applyKeptSchedule` starts the job after a change on the tab or on the pages of schedules; a new default goes to each machine without a schedule of its own. `readVariables` passes it, so a repeated setup changes nothing.
  `runRoles` saves what was written, and the page compares that with what is wanted. A machine without such a note was set up by an older version, whose role left out other packages, so the page offers to bring the schedule to it.
- **`install_updates`** starts `fleet-updates.service` on the machine with `systemd-run` and reads its output every 3 seconds. dpkg goes on when the connection breaks, when the worker stops and when the job is cancelled. Script, output and result are in `/run/fleet-updates`,
  in memory, so a full disk does not lose them. It waits up to 10 minutes for the locks of apt, and refuses when less than 500 MB are free (150 MB on a separate `/boot`). `security` runs `unattended-upgrade`, so it leaves out the
  same packages as the timer. The folder is removed only after a job has read the result: the next job first shows and saves what an unread one did. A shutdown waits for the script (`trap`), up to 15 minutes. `all` runs `apt-get upgrade --with-new-pkgs`, which removes nothing. Neither changes the release or restarts the machine.
- **`restart_machine`** runs when the owner asks, or in the window of the machine: see "The restart window". The first is refused while packages are being installed, while another machine with the same main role restarts or has public SSH closed, and for up to a day after a restart of one that failed or was cancelled, until a full check has seen that machine again (`findRestartProblem`). On a machine whose public SSH is closed the machine itself looks once more in the moment before the restart (`readOpening` in `src/worker/updates/askAboutSsh.ts`), and does not restart when that would open SSH or nobody can tell. In the window the job is then skipped with the reason. It waits for a new boot ID.
- Both compare the enabled services and the containers that run with those before (`runningServices.ts`), and fail with the names of what is missing. Docker is asked at its socket: `docker ps` refuses a daemon that is older than itself, which
  is the normal state after `docker.io` of Ubuntu was updated.

### The updates of several machines

`startUpdateRun` queues one job `update_machines` for the machines that were chosen on `/updates`, in the order of that page. Its parameters (`updateRun`) hold the state of each machine. `advanceRun.ts` has the rules.

- **One machine at a time, whatever the limits of Settings > General allow** (they are beyond the spec, `DECISIONS.md` 277 and 278)**.** Section 6 of the spec wants it. The limits come on top: the installation on a machine is a job of its own and waits for a place.
- **Each look is short.** The step returns `lookAgainIn`, so the job takes no place while it waits. It goes on after a restart of the worker, except in the middle of an installation: that job then ends as interrupted, although dpkg goes on, and so does the run. When the worker was off for over an hour, or a backup was restored, `endInterruptedJobs` ends the run before any job starts.
- **A machine is done** when its job has succeeded, a full check that began after it has succeeded, it is not down, no finding is open that was not open before, except about updates, and no monitor of it is down that was up before. A monitor has 4 minutes to come back. The first machine is watched for 10 minutes. The check may take 20 minutes, and a machine may be silent for 10, because Tailscale is read only every 5.
- **Anything else ends the run.** The page then says for each machine: done, failed with the reason, not started, or not finished. The last one is a machine whose installation had begun when the run was cancelled or ended. **Continue with the rest** takes all that are not done.
- **Cancelling** starts no other machine, and takes back an installation that is queued. One that runs goes on to its end.
- A machine waits while another job of it, or an installation, restart or lockdown of one with the same main role, is under way, and while one of them has not been seen since a restart that did not end well. After an hour the run ends.
- **Refused as a whole** when one of the machines is one that `findUpdatesProblem` refuses, or while another run goes on. No machine is restarted.
- Alerts of monitors are quiet for a machine whose turn it is, through `findMachineOfRun`. See "Uptime".
- **To refuse a machine only in these runs,** put the rule into `findRunProblem` (`updateRun.ts`), which the start, **Continue with the rest** and the question before use, and into `start` in `advanceRun.ts`, which asks again before each machine. Not into `findUpdatesProblem`: that also guards
  single installations, restarts and schedules. The page Updates knows only `canInstall`, so a reason there needs a field in `MachineUpdatesRow`.

### The restart window

The task `restart_window` is off until the owner turns it on, for all machines or for one. The window is in UTC, as all schedules are, and shown in the timezone of Fleet.

1. When the machine's time in the window has come, `tasks/restartInWindow.ts` queues a `restart_machine` with `restartUntil`, the end of the window. A machine that needs no restart is skipped with the reason. While a job runs on the machine the task stays due until the window ends.
2. The job looks every 30 seconds, without a place, until nothing is in the way (`findRestartRefusal`, `findRestartWait` in `automaticRestart.ts`) or the window has ended. Both are asked again in the transaction that saves `restart` in the parameters. **This mark is what other machines see**, so two with the same main role never go together. A job that only waits holds up no other job, also not on its own machine (`hasJobAhead`). The window is looked up at each look, because the owner can move it.
3. It never restarts a machine that has an open critical finding about SSH, the firewall or Tailscale, that is not connected to Tailscale, or whose last full check failed: it might not come back within reach. Nor one that has restarted since that check.
4. A machine with the same main role that restarted within the last day must have been seen by a full check since, and must not be down.
5. After a stop of the worker, a job with the mark only waits for the return and does not send the restart again.

Each restart is an event `machine_restarted`. When the machine is not back or has not restarted after 15 minutes, or something that ran before is missing, a critical message goes out (`tellAboutRestart`). **Run again** on such a job is an ordinary restart now.

### Where each package plugs in

| Package | Where its work is | Keys and types |
|---|---|---|
| A, `fleet-audit` | `bootstrap/roles/audit/**`, then a new recording beside `tests/recorded/fleetAudit/machine-after-setup.json` | `auditChecks` in `src/shared/audit.ts` has the names and forms. Built. `docker-and-proxmox.json` in the same folder is recorded, `later-checks.json` made up |
| B, checks (built) | See "Checks". C puts its button into `checks/CheckItem` and D, I read `listFindings` of `src/server/checks/readChecks.ts` | `checkDefinitions`, `CheckDifference`, `appliesFrom`; task `quick_check`; tab `checks`; tables `expected_state`, `check_result`; `notify` |
| C, fixes and firewall | Done. See "Fixes" | `resolveFinding`, `MachineChange`, `readFirewallPage` |
| D, schedules and notifications | Built: see "The pages of schedules" and "Notifications" below | |
| E, Pulse and traffic | Built. See "Pulse and traffic" | |
| G, system details | Built. The sections are saved by `saveDetection`; the reader only removes old versions. See "System details" in `docs/data-model.md` | A new part of a section: its form in `items.ts`, its value in `describeSections.ts`, its text in `parts.ts`. Page, changes and search follow by themselves |
| H2, updates of several machines | Built. See "The updates of several machines" and "The restart window" | `startUpdateRun`, `advanceRun`, `queueWindowRestart` |
| I, Tailscale, matching, dashboard | Done. See "Finding the machine of a device" and "The dashboard" | `planLinks`, `saveItems`, `readMonitoring`, `readIntegrationHealth` |
| J, home gateway | Done. See "Machines at home" | `Access.route`, `probeAccess` |
| K, TrueNAS | Done. See "TrueNAS" | `listTrueNasMachines`, `readTrueNasSnapshot`, `trueNasCheckKeys` |

`readMachine/`, `tasks/` and `fixes/` without more are below `src/worker/`.

- **`notify(transaction, …)`** (`src/server/notifications/notify.ts`) puts a message in the outbox. Call it in the transaction that saves the finding. The same `dedupeKey` is never put there twice, so a finding that may come back needs
  something in the key that changes, such as the moment when it was first seen. **From a check, only for what is critical and new.** The daily summary reads all open differences from `check_result` by itself, so a call for a
  warning says it twice there, and a daily repeat of a critical one too. What is in no `check_result`, such as traffic, calls it for a warning as well.
- **A job of these** gets its details from `parameters`, checked with Zod, as `lock_down_machine` does. `src/shared/jobs.ts` has the titles and steps of all jobs. Split a step there when one is not enough.
- **Shared files** that several packages touch in one line each: `schedules.ts` and `jobs.ts` in `src/shared/`, `MachinePage.tsx`, `events.ts`. Keep those changes small.
- **The phases 3a to 3d** are built. Each has its files and keys here:

| Phase | Where its work is | Keys and types |
|---|---|---|
| 3b, uptime | Built. See "Uptime" | Tasks `monitors_check`, `heartbeat_send`; job `try_monitor`; tab `uptime`; event `monitor_changed` |
| 3c, SFTP storage | Done. See "SFTP storage" | Tasks `sftp_login_check`, `sftp_folders_check`, `sftp_space_check`; jobs `read_sftp_host_key`, `test_sftp_login`; `sftpCheckKeys`; tab `storage`; event `sftp_changed` |
| 3d, benchmarks | Built. See "Benchmarks" | |

- **The packages of Phase 4:**

| Package | Where its work goes | Keys and types |
|---|---|---|
| 4A, services | Built. See "What runs on the machines" | `listServices`, `readContainerReadings`, `saveDokployList` |
| 4B, Dokploy in the setup | Built. See "Dokploy" | Jobs `test_dokploy_keys`, `register_in_dokploy`; step `dokploy`; `changeDokploy`, `dokploySetupAccess`, `readDokployPlace` |
| 4C, sending logs | Built. See "Sending logs" | `readLogServers`, `logServerAccess`, `readLogDelivery` |
| 4D, reading logs | Built. See "Errors in the logs" | Tasks `log_counts`, `log_silence`; job `read_log_errors`; check `logs_silent`; tab `errors` |
| 4E, logs of TrueNAS | Built. See "The setup of a TrueNAS system" | Step `truenas_logs`; `planLogs`, `findTrueNasLogsProblem` |

- **The packages of Phase 4b (HTTPS):** see "Certificates: the foundation".
  A page, a card or a column is added together with its work, never before.
- The checks of Phase 3 are in `ownTaskCheckKeys`, so a full check never judges them. The tasks with `runsOn: 'sftp'` run on SFTP storage with a row in `sftp_endpoint`, and on nothing else. `readTaskMachines` in `checkedMachines.ts` says on which machines a task runs, for the scheduler, the schedules and their pages alike.
- **Another column or table:** rule 12 of `AGENTS.md` counts: at most one migration in a work branch, made last. Most packages of Phase 3 were told to make none and to ask the lead. That was the way of that phase only.

## Certificates: the foundation

Fleet does not get, deliver or show a certificate yet. What exists is what the three packages of Phase 4b share:

| What | Where |
|---|---|
| The certificate and its private key, sealed, one file for each | `src/server/certificates/certificateFiles.ts`. Who can read them: "Private keys of certificates" in `docs/security.md` |
| Let's Encrypt or its staging service | Setting `certificate_settings`, `readCertificateSettings` and `saveCertificateSettings`. `readAcmeDirectory` gives the address. No form changes it yet |
| The certificates in Dokploy | `listCertificates`, `createCertificate`, `replaceCertificate`, `removeCertificate` of `changeDokploy`. What Dokploy does with them: "Certificates" under "Dokploy" in `docs/integrations.md` |
| From a new certificate to the machines | `queueDeliveries` queues one job `deliver_certificate` for each row of `certificate_target`. Call it in `saveRest` of `saveCertificateFiles`, so that no machine is forgotten |

| Package | Where its work goes | Keys and types |
|---|---|---|
| 4b-1, getting and renewing | `src/worker/certificates/`, `src/server/certificates/`, `src/server/checks/judges/certificates.ts` | Task `certificates_renew`; job `issue_certificate` with `certificateId`; check `https_certificate` |
| 4b-2, delivering | `src/worker/certificateDelivery/`, `src/server/certificateDelivery/` | Job `deliver_certificate` with `certificateTargetId` |
| 4b-3, private names | `src/worker/privateNames/`, `src/server/checks/judges/privateNames.ts` | Task `private_names_check`; job `protect_private_name`; check `private_name_refused` |

- **The steps, tasks and judges of these keys are stand-ins** (`isNotBuilt`, `notBuiltTask`, `isNotJudged`). Nothing starts the jobs, the tasks have `isBuilt: false`, and the checks apply to no machine. Each stand-in is in the file of its package, so no package has to change a list of another one.
  The last package removes the three functions.
- **Save only through `saveCertificateFiles`.** It refuses a key that does not belong to the certificate. Dokploy and Traefik say nothing about such a pair, and every visitor then sees a certificate error.
- **The fingerprint in the database can be newer than the file.** `saveRest` runs right before the new file gets its name. When the worker stops or the disk fails between the two, the new key is lost. So 4b-2 compares the file with `certificate.fingerprint` before it delivers, and 4b-1 then gets a new certificate.
- `jobTypesToCome` in `src/shared/jobs.ts` keeps the three jobs out of the filter under Diagnostics. Each package takes its own job off the list.
- **The setting counts for the next certificate.** One that exists keeps its issuer until it is renewed. Whoever builds the form has to say that browsers refuse the certificates of staging.
- `FLEET_ACME_DIRECTORY` is for tests only and replaces the addresses of both services.

## Sending logs

How a machine sends is in "Role: logs" in `docs/bootstrap.md`, and who can read and write in "The log servers" in `docs/security.md`.

| Part | Where |
|---|---|
| The list of log servers, in their order | Setting `log_servers`, `readLogServers`. Null means that it cannot be read, which is not the same as none. `saveLogServer` keeps the place of each and adds a new one at the end |
| The two tokens, made once for both | `logServerAccess`, the file `integrations/log-servers` |
| Why a job may not start | `src/server/logServers/findLogProblem.ts`, asked when it is started, run again, and by the job itself |
| The card in Settings > Integrations | `components/logServers/LogServers.tsx`, from `readLogDelivery`. Everything comes from the database: who sends where is from the last check of each machine |
| How much space the logs use | Task `log_space`, once a day, into the setting `log_space`. A week after the second server it writes one message |

- **`deploy_log_server`** works only on a machine with the role Logging (code `log`), never on the Fleet host or a storage machine. It runs the role `log_server` with the tokens in `/run/fleet/log-server-tokens` and removes that file afterwards
  (`withSecretFile`). Dokploy has no part in it. **The server comes into the list only after each token was tried**, also for what it must not do, and after nothing answered without a token, since `vlagent` throws away what a half-ready server
  refuses. A second run keeps the logs. With one log server its result says to set up the second one before **Send from all machines**, as the guide does, or every machine would need two jobs.
- **The card names three kinds of machines with the role:** the log servers, those that can become one (`candidates`), and those that Fleet has not set up (`notSetUp`), with a link to their setup.
- **`send_logs`** runs the role with the tag `logs`, writes a line with a random mark and waits up to 2 minutes until every server has it. "Send from all machines" starts one for each machine.
- **`test_log_servers`** stops one log server for 3 minutes and compares 60 numbered lines. A unit on the log machine stops it and starts it again, also when the unit is stopped, and both units are turned on, so they come back
  after a restart of the machine. Nothing stays stopped when the worker ends in the middle.
- **The Fleet host** gets a command to copy: `install.sh --logs`. Nobody tells Fleet that it ran, and the full check comes every 6 hours. So `log_silence` compares where the newest hourly audit says that the host sends with what Fleet saved, and asks for a full check when they differ (`checkFleetHostAgain.ts`).
  The role `audit` renews that audit after `vlagent.service` changed, so the card is right within about 10 minutes.

## Uptime

Two things: the heartbeat, which tells the owner when Fleet itself is down, and the monitors. `src/worker/uptime/` asks, `src/server/uptime/` decides and saves, `src/shared/uptime.ts` has what a target may be.

**The heartbeat.** `sendHeartbeat.ts` asks the address of the owner once a minute, after a write to the database and a good answer of `web`. So it stops too when the worker hangs, the disk is full, or `web` is down or hangs.

- **The question to `web`** is `GET /healthz` through the Unix socket `/socket/web.sock` (`askWebApp.ts`), because the two containers share no network: see "The worker asks the web app" in `docs/security.md`. The folder is the volume `fleet-web-socket` of `compose.yaml`, in memory. It is not in the data folder, because on a full disk a new file there can take the last block that SQLite needs, and `web` then crashes at every start.
- **`listenForWorker.ts` opens the socket** and passes `GET /healthz` to the same handler as the port, in `src/web/main.ts` and for `pnpm dev` in `vite.config.ts`. Every other request is refused before the app sees it, most with 404. A connection that stays silent or does not finish its request is closed within about 10 seconds. Every 10 seconds, and right after it made the file, `web` asks for a random path through the file and looks whether that request arrives in its own process. If not, it logs a warning and makes the file again: at once, or at the next look when it had only just made it. Nothing about the file itself is trusted, because another process can replace it in the moment after it was made. The file is made as `web.sock.new` and renamed. A folder at the path is only logged: it has to be removed by hand. After `web` has stopped, its file stays behind, which does no harm.
- **Without `FLEET_SOCKET_DIRECTORY`,** which means a `compose.yaml` from before it, the worker sends without the question, and the card in Settings > Integrations says so and names `install.sh`. A release brings its own `compose.yaml`, so this happens only where somebody replaced the images alone.
- **A good answer** is 200 with `{"status":"ok"}` within 5 seconds. It shows that `web` takes requests, runs them through `src/start.ts` and reads a row from the database. It does not show that a page can be drawn, that `web` can write, or that anybody outside the machine reaches it.
- **Otherwise the run fails** with "The web app did not respond, so no heartbeat was sent" or "The web app is not working (HTTP 503), so no heartbeat was sent", which is on Settings > Schedules and Integrations until a run succeeds. Diagnostics leaves out all tasks that ask a service. Getting started shows it as "Last signal not sent" and not as "Not working", because the ping URL is in order. The reason of a 503 is in the log of `web`.
- **No second try.** The next minute is the next try. With a period of 1 minute and a grace time of 5, the outside service raises the alarm 6 minutes after the last signal, so single misses do no harm. Measured on test machines at one signal a minute: a restart of the machine cost 1 signal, a removed socket 1, `fleet restore` 1 (about 2 minutes), 2 minutes without `web` 2, and a new container 0. In 31 minutes under load none was missing. With a longer interval one miss lasts a whole interval and raises a false alarm, unless the grace time is longer than that interval.
- **During an update no heartbeat is sent at all,** as no other task runs, from the download to the end of the 2 minutes in which the updater watches. `web` has worked for those 2 minutes when the signals start again, so the question to `web` makes the gap no longer.
- **Test and save** sends only the test signal and does not ask `web`, which is what runs it.

**One round** (`monitors_check`, every 30 seconds, only with `NODE_ENV=production`):

1. `checkDueMonitors` takes the monitors whose interval is over. After a failure the monitor, and all others of its machine, are due at every look until it is known whether it is down.
2. `openPlaces` opens the places: the Fleet host always, and the machines that the owner chose.
3. `checkFrom` lets the place look up the name, asks `findAddressProblem` about **each** of them, and sends the request to that address and not to the name. A redirect starts this again. A failure is repeated once at once.
4. `judgeMonitor` makes one state for each address family out of the places, and `saveRound` saves it with the results.
5. `announceOutages` decides about messages.
6. `rollUp` adds up every hour that is over, and removes single results after 7 days and hours after a year.

| State | When |
|---|---|
| `up` | It works from every place that could check |
| `partial` | It fails from some, at most half. Also when it fails from the only one that could check while others could not |
| `down` | More than half of those that could check failed, as often in a row as `failuresBeforeAlert`, at first 2. During an outage a place that saw it and cannot check any more, for whatever reason, still counts as failing. So the outage ends only when at least half say that it works. One that nobody was told yet ends as soon as every place that can look says so, and is not told while no place can look |
| `unknown` | No place could check. It changes nothing about an open outage and counts for no percentage |

**Places.**

- **The Fleet host** (`centralPlace.ts`) asks with Node, and with `ping` of its image. It has no IPv6 inside its container, so IPv6 is checked only from other machines.
- **Another machine** (`remotePlace.ts`) gets one fixed script (`batchScript.ts`) over one SSH connection for the round. It uses the `bash`, `curl`, `ping`, `getent` and `ip` that are there. Nothing is installed or left behind. **Targets go in through its input as checked lines,** never into the command.
  The script reads its input until the round is over, so one SSH session has all questions, however many monitors hang: a server allows only 10 sessions at once. `curl` gets at most 100 websites at a time and opens all of them at once, which it does not do by itself above 50.
  A program that is missing there leaves the place out, with the reason on the page. So does a login that is gone for good.
- **A refused login is saved at once,** as a job does it (`rememberRefusal` in `src/worker/ssh.ts`): the login is `refused`, a wrong key gives one event, and nothing logs in there again until the owner has tested it. From that round on the place does not count. A machine that is only away changes nothing about its login.
- **What counts as an answer is the same everywhere:** the status, all headers (at most 256 KB), and the first part of the page or its end. `curl` says more than that, so `readAnswerLine` looks at its exit code and at what came.
- **A machine never checks its own address,** because that says nothing about visitors. It is left out, with the reason on the page (`exclusions.ts`).
- Machines at home are offered last and never suggested.

**A name without an address** can have several reasons, and only the name server says which. **The answer is kept for each address family** (`Lookup.unanswered`), because one of the two can get lost. `getent` does not, so the script sends a question of its own to the server in `/etc/resolv.conf`, and looks in the answer for records of this family and not only for those that lead to another name. It asks with the search domains too, in the order of `getent`. The Fleet host uses `Resolver` of Node, and `lookup` only for a name that this does not find, which knows search domains and `/etc/hosts`:

| The name server of the place | The result |
|---|---|
| Says that there is no address of this family, and has one of the other | With both families the family is left out. A monitor of this family alone fails |
| Says that there is no address at all | It fails. With both families that is one failure, for IPv4, and IPv6 is `unknown` |
| Gives no answer for this family, or an error, and an address of the other | `unknown`. Nothing is known about the name |
| Gives no answer for one family, and says that there is no address of the other, which it can still remember | It fails, like no answer for both. IPv6 of a monitor with both families is `unknown` |
| Gives no answer for both, and one for a name that nobody has and that no server can remember | It fails: visitors cannot find the website either. Enough places that agree make it `down` |
| Gives no answer for any name | The place could not check |
| Has an address, and `getent` does not get it | The place could not check |

A port that should be closed is `unknown` where the others fail, because nobody tried it.

**Left out has two reasons, and they are not the same** (`PlaceResult.excludedBy`). `name`: the name server told a place with IPv6 that the name has no such address. `place`: this place can never check it, because it has no IPv6, refuses the login, is retired or not checked, or the address is its own. **Only `name` ends an outage** (`findAbsence`). With `place` alone the outage stays open, the state is `unknown`, and Fleet looks at the usual interval. A failure that was not confirmed before no place could look counts for 5 minutes more, and is then forgotten. For a name of the tailnet the machine of Fleet asks the name server, and the place says whether it has IPv6. Without an outage there is then no state for the family.

**What a place sends is never trusted.** `readAnswerLine` refuses a line above 3,000 signs before any expression reads it, and every expression has bounded numbers: one line of 4 MB once took an expression hours, and nothing else of the worker runs meanwhile. An address must be one, and an answer must fit the kind of its question, so that nothing from a place looks like a fault of Fleet.

**A fault of Fleet** is told once a day for each monitor that it reaches, with at most 5 messages a day (`uptime_faults` in `setting`). The last one says that it is the last.

**A fault of Fleet is never shown as a place that could not check.** A place throws a `PlaceProblem` when the machine is the reason. Every other error goes to `onFault`: into the log with its place in the code, to the owner as one message a day, and the task `monitors_check` fails, which the page shows. Do not catch errors in a place without looking at their code.

**The time of a round.** One try from one place may take the time limit of the monitor and 13 seconds more: 9 for a name server without an answer, and the rest for the login and a slow machine. A connection on which nothing came for 14 seconds is given up, and the next question logs in again.

**Messages** (`announcements.ts`). One when it is down and one when it works again, kept under a key for the outage, so a restart of the worker sends none twice. When all monitors of a machine fail, there is one for the machine. For that the first one waits up to 75 seconds. A port that should be closed does not count there, because it is fine on a machine that is gone, and its own message says that it is open (`wordOutage`).
While alerts are paused, a job or an update runs on the machine, for 2 minutes after a job, or when the machine is not in use, nothing is sent. What is still down afterwards is told then. A certificate that ends within 14 days goes into the daily summary.

**Trying a monitor** before it is saved is the job `try_monitor`, because `web` asks nobody anything. It writes only into the parameters of the job.

**An update of several machines** asks the monitors too (`listDownMonitors` in `advanceRun.ts`). Meanwhile they are checked every 30 seconds. Each must have been checked after the installation, and one that was up before may take 4 minutes to come back, or the run stops.

**The page** reads hours and not single results for everything before the last full hour. Its queries use `crossJoin`, because SQLite then keeps their order: without it they go through a whole year. With 53 monitors on 3 places and 330 days (1.26 million hours) the whole page takes about 1 second on a virtual machine with 2 slow cores, 1.5 the first time, and reading alone a quarter of a second on a fast computer. Most of it is the sum over 90 days.

## Benchmarks

The job `run_benchmark` measures CPU, disk and network of one machine. What is decided is in `src/server/benchmarks/`, what talks to the machine in `src/worker/benchmarks/`, and what runs there is one
program, `bootstrap/roles/benchmark/files/fleet-benchmark`: see "Role: benchmark" in `docs/bootstrap.md`.

1. **Queued** by the task `benchmark`, by **Benchmark now** (`startBenchmark`), 10 minutes after a setup (`queueAfterSetup` in `finishSetup`), or the next day after a first slow run (`queueRepetition`), once and without the network. The last two only when the schedule is on.
   A run of the schedule whose turn did not come is queued for the next night (`queueNextNight`). A repetition that waits while the schedule comes takes its place, so it then measures the network too.
   Its parameters have `benchmark`: who asked, and until when it may wait. That is the end of the window, or 3 hours. **Benchmark now** takes over a job that waits.
2. **`begin`** judges everything again in one transaction: the machine (`findBenchmarkProblem`), open findings about disks, RAID or a filesystem that went read-only, and whether another benchmark runs. Then it adds the row of `benchmark_run` without a `status`.
   While it runs, other jobs of the machine are refused, except closing public SSH, which waits in the queue (`findBusyProblem`). Only a restart whose window is open can come before it.
   **That row is the lock for all of Fleet** (`findRunUnderWay`). While another has it, the job goes back to the queue and holds up no other job, also not on its own machine (`isWaitingBenchmark`).
3. **`prepare`** asks the machine what is in the way (updates, backups, a RAID array or pool that is rebuilt, space, load), and runs the role when `fio`, `iperf3` or `openssl` is missing. With an obstacle the run is saved as `skipped` with the reason.
4. **The program runs in a transient unit** of systemd, `fleet-benchmark.service`, and looks for the same obstacles itself right before it begins. The worker reads its progress every 5 seconds.
   What is in the way is not looked for again after that. Each answer has the boot ID of the machine and says whether it is shutting down, because systemd ends the test while SSH still answers. So a restart is named as the reason when the machine is back within 2 minutes. After a longer one it says that the machine does not answer. A part without a result, such as after `fio` was killed, makes the run `failed`, and the other values are kept and shown.
5. **The end, whatever it is,** stops the unit. `ExecStopPost` deletes its folder in `/run`. The test file has no name from the beginning, so it is gone with the last program that has it open.

**When Fleet is gone,** the program ends by itself 90 seconds after the last look, and the unit has a limit of 15 minutes. So a run that failed without an answer keeps others waiting for 2 minutes more: the machine may still be at it.
A worker that stops ends its run through `end` of the job definition, or its next start does (`endLeftRuns`).

- **Never measured:** the Fleet host, TrueNAS, network devices, SFTP storage, and machines that Fleet only watches. On a Proxmox node the schedule is off until the owner turns it on, on the tab Benchmarks.
- **The network test** (`planNetwork`) is off at home and where the allowance, or how much of it is used, is not known, until the owner turns it on for the machine. It is off for everybody when less than 20% of the billing period's traffic is left.
  Its limit is the one of **Settings > Benchmarks** or 1% of the allowance, whichever is less. It counts in and out together, for the whole run with all repeated tries.
- **Judging** (`compareRuns.ts`): the usual value is the middle one of the first three runs. Slower means more than 25% worse. A warning needs every run to be slower for a week or longer. The network is shown and never judged, because the other end belongs to somebody else.
  A disk test that took less than `leastDiskSeconds` is shown, and neither judged nor part of the usual value. A speed of the network over less than `leastNetworkSeconds` is never shown as a number. Each direction without a speed has its reason in `problems`.
  A new version of the test, or of the program that measured a value, begins a new baseline for that value. So does another number of threads, for all threads together.
- **The results outlive the machine as it was:** `machine_then` has the plan, price and hardware at the time of each run, and a retired machine keeps its tab.
- **Steal:** each run has the steal during the test. `steal_read` reads the counters of the kernel once a day, and the average between the last two readings is shown beside the run. No history is kept.
- **No Run again** on such a job. Its run is saved as it was, and a new one comes from **Benchmark now**.

**When you change how something is measured,** raise `TEST_VERSION` in the program. Otherwise old and new values are compared with each other.

## Pulse and traffic

**`web` never asks Pulse.** The poll `pulse_read` in the worker (`src/worker/tasks/readPulse.ts`) writes everything that the pages show, so they work when Pulse is stopped. They then call the data old, with its time.

| Part | Where |
|---|---|
| The access | `readPulseAccess`: what was entered in Settings, locked with Fleet's secret key, or else `status/pulse.json` from the installer |
| The poll | All items of type `agent`, linked with `planLinks` and saved with `saveItems`. A machine that Fleet does not know goes to Discovered, never into the inventory |
| Specs | Threads and RAM are taken only when nothing was detected (`specs_source` is `none`) |
| Joining Pulse | `connectToPulse`. For a server: a token of its own, the role `pulse_agent`, a wait of up to 2 minutes for the first report, then the older tokens of the machine are deleted. Before the role has started, a failure deletes the new token. After that the agent can have either, so both stay until an installation succeeds. For a Proxmox node: its read-only token and the fingerprint of its certificate go to Pulse |
| In a setup | `pulse` comes after every step that closes a way in, and its failure does not stop the setup. The page of the machine then has a warning above the tabs with the reason and the button (`connectionProblem` in `readPulseUsage`). It stays until such a job or a new setup succeeds, or the machine reports to Pulse. In the job `install_pulse_agent` a failure is one |
| Who cannot join | A machine without an address on the tailnet, such as one that is reached only through a home gateway: refused by the button and skipped in a setup, with the reason. With Tailscale of its own a machine at home joins like any other. Its traffic is not counted |
| Checks | `services_pulse_agent` finds the agent by itself. The job needs no row in `changesOfJobs`: its user cannot log in and gets the group of Docker only from its unit, so `/etc/group` does not change, and it listens only on `127.0.0.1` |
| The page | `readPulseUsage` for the tab Usage. **Open Pulse** leads to the address for the machines, because the one for Fleet exists only inside the Fleet host |

**How traffic is counted** (`src/server/traffic/`):

- Pulse gives counters since the start of a machine. Each poll adds the difference to the period (`addTraffic`). `traffic_counter` has the last counters.
- **A counter that is lower than before started again,** so all of it is new. What was sent between the last poll and the restart is lost. When that gap is more than 5 minutes, the period is marked as incomplete.
- **A period** runs from the reset day to the next one at midnight in UTC (`findPeriod`), whatever timezone Fleet shows. Day 31 is the last day of a shorter month. Without a reset day it is the calendar month. After a change of the day the bytes stay and the period is incomplete. Two rows that become one are added up.
- **Which interfaces count** (`findCountedInterfaces`): each one with a public address, once, however many addresses it has. Without any, the one of the default route, for a provider that translates addresses. One that was away starts again and makes the period incomplete. Never a virtual one, and never a VLAN beside its own card, whose bytes are in the card's.
- Nothing is counted at home. A Proxmox node has no counters in Pulse, and its page says so.
- **When the way of counting is not confirmed,** in and out together are compared with the allowance, because that is the strictest way, and the page says "Counting method not confirmed".

## TrueNAS

A machine whose main role is TrueNAS is only watched, with one exception: the setup with a temporary key. `findSetupExclusion` refuses every other job for it, and a test tries all of them. A machine cannot get this role while a job for it waits or runs. **`web` never asks TrueNAS or Pulse.**

There is one form of the data, `TrueNasData` in `src/shared/trueNas.ts`, and two sources:

| Source | How |
|---|---|
| Pulse, the way of the spec | The poll `pulse_read` calls `readTrueNasOfPulse`, only when Fleet has a TrueNAS system, and keeps the answer in the `pulse` snapshot of the machine as `trueNas`. Fleet has no key |
| TrueNAS itself, **beyond the spec** | The poll `truenas_read`, only for a system whose key the owner entered |

`src/server/trueNas/trueNasReading.ts` chooses: the direct answer while it works, then Pulse, and else the newest old one. The task whose source counts writes the threads, the RAM and the version, the apps and the checks (`applyTrueNasAnswer`). Findings have the same names from both, so a change of the source makes no new ones. Only a disk that is gone gets another one, because Pulse does not give its serial number.

| Part | Where |
|---|---|
| The page | `describeTrueNas` for the tab TrueNAS, which names the source. The tabs System and Disks are hidden, because only an audit fills them |
| Apps | Rows of `service` with the source `truenas`. Listed on the page Services with the state that TrueNAS gives, and a link when Fleet has a key |
| Virtual machines | Only on the tab, as guests of a Proxmox node are only on the page of their node |
| Checks | `judges/trueNas.ts`. A pool that is neither `ONLINE` nor `DEGRADED` is critical and comes first, all others are warnings |
| The look from outside | `lookAtTrueNasFromOutside`, by the task `full_check`, for a system with a public address (`listTrueNasSeenFromOutside`). The usual ports and those of its apps, never a login |
| The direct reader | `src/worker/trueNas/`: `trueNasClient.ts` speaks JSON-RPC over a WebSocket, compares the certificate before it sends the key and calls only methods that look. `readTrueNasData.ts` reads, `readTrueNas.ts` is the poll |
| Its access | `src/server/trueNas/trueNasAccess.ts`: address, port, user, key and the trusted fingerprint, locked in one file for each machine |
| Its way through a home gateway | `withStreamThroughGateway`: TLS runs from the worker to TrueNAS inside `ssh -W`. A private address that is not at home is refused |

- **An answer that did not come ends no finding and starts none.** The old data stays with its time, the checks become `unknown` with what was known. Silence is never `down`. How old an answer of Pulse is comes from `lastSeen` of the system, because Pulse repeats old values.
- **TrueNAS's alerts about a pool or a replication are no second finding** when Fleet has read that part itself. The page shows them all.
- After each poll of Pulse, also one that failed, `judgeTrueNasOfPulse` judges all TrueNAS systems. One that nobody reads any more, such as after its item was unlinked, loses its findings and apps.
- **A part that fails loses only itself** and is named in `notRead`, in both sources.
- When the main role changes, the next poll deletes the key, the snapshot, the apps and the checks.

#### The setup of a TrueNAS system

`trueNasSetupJob` in `src/shared/jobs.ts` names the only job that changes a TrueNAS system. It is not in `changesOfJobs`, because that list is about machines that Fleet manages. The server functions are in `src/server/trueNas/trueNasSetup.ts`, the page is `TrueNasSetup.tsx`.

1. `startCertificateReading` queues `look_at_truenas` without a user or key. It saves only the fingerprint.
2. `startSetupPreview` queues the same type with the key. It makes the plan (`planSetup.ts`) and saves it in `job.parameters` as `trueNas.plan`.
3. `startTrueNasSetup` gets the ID of that look and the key again, and takes the address, user, fingerprint and plan from the look, never from the page.

- **`listTrueNasChanges` makes the text of each change, and that text is what the owner approves.** Each step makes its part of the plan again and compares the texts (`requireApproval`). So a new kind of change needs its text there, or no step can make it.
- **Every step logs in by itself** (`withTemporaryKey`), so a key that was revoked in between is noticed. It saves what the login says about the key in `trueNas.temporaryKey`: `exists`, `refused`, `deleting`, `deleted` or `dead`. `describeTemporaryKey` turns that into the sentence on the page of the job, also for a job that was cut off.
- **No job of these can run again.** The key is gone, and a new list has to be approved. The page links to the tab.
- **A connection of Pulse is sorted by `tellApart` in `planSetup.ts`:**

  | It is | When |
  |---|---|
  | this system | its address and port can only be this system: the entered ones, the tailnet, or a private address in the home of Fleet. Or it works and is tied to the confirmed certificate |
  | another system | it does not show the signs above, and uses another user than `pulse` or leads to the tailnet address or name of another TrueNAS system in Fleet. A note names those with another user, when a new connection would be added |
  | unsure | anything else: a hostname, another public address, one that works with another certificate, such as behind a proxy, and one with the same certificate that does not work |

  A public address is never paired with the port of the web page, because a router can lead that port to another system. The ID of a connection that is changed is compared too, because its text has only the name.
- **An unsure connection stops the setup only when the key `fleet-pulse` would be deleted** (`findUndecided`). The page asks which one is this system, and `decideConnection` turns the answer into a change that is approved like the others. The others that stay unsure, and those of this system that do not work and stay as they are, are named where the key is deleted. The server and every step of the job check the same.
- **TrueNAS can go on with what Fleet asked for after Fleet stopped waiting.** So a slow answer while the app is installed is no failure, and `takeKeyBack` looks more than once.
- **The step `truenas_logs`** (`sendTrueNasLogs.ts`) adds the log servers of Fleet to those in TrueNAS. TrueNAS overwrites its whole list, so `addLogServers` reads it in the same login and sends every entry back as it was. What cannot be done is
  in `logs.problem` of the plan: it is shown, and changes nothing about the approval. Afterwards Fleet logs in up to four times and looks on each log server for the line of the audit log with the ID of that session, and not for an address, because what a log server sees can be another one. **A line that does not come
  is no failure,** because the step after it deletes the key of the administrator.
- With nothing left to change, a setup still deletes the temporary key.

**To be without the direct reader**, delete `readTrueNas.ts` and `readTrueNasData.ts` in `src/worker/trueNas/` (the other files belong to the setup), what saves, trusts and removes a key in `src/server/trueNas/trueNasAccess.ts`, its server functions in `src/functions/trueNas.ts`, `TrueNasAccessForm.tsx`, the task `truenas_read`, the check `truenas_access`, `tests/unit/trueNas.test.ts`, and the source `truenas` in `trueNasSources`. The compiler names what still uses them. Keep `listTrueNasMachines`.

## Dokploy

Only `worker` reaches Dokploy, so `web` starts a job for everything that asks it, and shows what is saved.

| File | Does |
|---|---|
| `src/server/dokploy/dokployKeys.ts` | The two keys: read, save, remove, and what their last test found |
| `src/worker/dokploy/testDokployKeys.ts` | The job `test_dokploy_keys`. New keys travel in the sealed queue of logins and are saved only when the first cannot write and the second can. A saved pair stays when Dokploy does not answer |
| `src/worker/dokploy/registerInDokploy.ts` | The step `dokploy` |
| `src/server/dokploy/registration.ts` | Which server of Dokploy each machine is, as the last job found it, and which machines never become one: the Fleet host, Proxmox nodes, and kinds without Docker |
| `src/server/dokploy/suggestRecords.ts`, `src/server/uptime/readMonitorChoices.ts` | What the domains in `service.domains` suggest. The second also suggests open ports, and of those that `tailscaled` holds only what Tailscale Serve offers (`tailscale.serve` of the audit). With an older `fleet-audit` it suggests none of them |
| `src/worker/dokploy/findDomainInDokploy.ts` | The line about Dokploy in the check before a move |

**The step `dokploy`,** in a setup and in the job `register_in_dokploy`:

1. Looks with the setup key for servers with any public or tailnet address of the machine, now or earlier, with one of its names, or with the saved ID. Two or more stop it, because Dokploy accepts an address twice. So does one that logs in as another user or on another port, or that the owner added with another address than the one on the tailnet. The message says what to change there.
2. Takes the SSH key of that server, else the one with the name `Fleet`, else makes that one. Fleet keeps only the public half.
3. Runs the role `dokploy_remote`, which adds the key to the admin user. When another program has port 80 or 443, the role changes nothing and the step fails with its name.
4. Looks again with the same rules, then creates the server, or changes its address or key. So a job that was cut off after this goes on with the same server.
5. Asks `server.validate`, and runs Dokploy's own setup **only when a part is missing**, because that restarts Dokploy's agent. What `server.setup` answers does not count. Only `server.validate` decides.
6. Saves the ID, the address, and the fingerprint of the key.

- **In a setup it comes after the lockdown, and its failure does not stop the setup,** as with Pulse. This differs from the spec, see `DECISIONS.md` 637. The page of the job and the page of the machine then say why, with the button (`setupProblem` in `readDokployOfMachine`), until such a job or a new setup succeeds.
- **After a change of the address on the tailnet** the page of the machine says so, and **Prepare it again** brings the new one to Dokploy. Nothing does it by itself.
- **Suggestions make nothing.** They are links to the form for a record or a monitor.
- A record is suggested only in a managed domain that Fleet has read, when the name has none or leads to another machine of Fleet. Wildcards and aliases are followed as DNS does. A name of which one record leads to another machine counts too. Nothing is said below a name with NS records, in a domain of its own that Fleet does not manage, when an address belongs to nobody in Fleet, such as a CDN, or when `runsOnMachineId` names the machine.

## SFTP storage

A login at a provider and no machine. Fleet only looks at it. `src/server/sftp/` keeps the login, `src/worker/sftp/` looks, `src/components/sftp/` is the tab Storage.

| Part | Where |
|---|---|
| The protocol | `sftpClient.ts`: version 3 of SFTP, as far as looking needs it. `sftpRequests` is everything that it can send. Names are bytes, never text |
| The login | `sftpSession.ts`: one `ssh -s`, with the password on a descriptor of its own. `LocalCommand` makes a file after the login, which is the only proof that it worked. The log of `ssh` (`-E`) says why it did not, and is never shown or kept. What the server shows to people goes to standard error, where it is only counted |
| Looking through folders | `walkFolder.ts`, with limits for time, files, bytes, waiting folders and the length of a path. It keeps the newest time, the sum and the folders that wait, and no list of files |
| One look | `lookAtStorage.ts`: login, work, and then the status, the snapshot and the checks in one transaction. The three tasks and the job `test_sftp_login` all go through it |
| The checks | `judges/sftp.ts`, from `Subject.sftp` |

1. Saving a login sets `status` to `untested` and queues `read_sftp_host_key`, which asks for the key without a login.
2. The owner confirms the fingerprint. Only then `test_sftp_login` is queued, and `ssh` knows no other key.
3. The tasks run while the status is `working` or `unreachable`. With `untested`, `refused` and `host_key_changed` they are skipped with a reason (`findSftpStop`), until a job that the owner started has worked.

- **`mark` in the snapshot** is another one after each change of the login. A look that began before the change saves nothing.
- **A folder that the owner changes during a look** keeps the change: the look gives a function that gets the row as it is when it is saved.
- **No name from a storage or its owner is the key of an object.** A folder can be called `constructor`. Use a `Map` or a list.
- **Only the login check lists the folder of the login,** so only it raises or ends a problem of the kind `folder`. What goes wrong after the login in another look makes only its own check unknown.
- **A look that began before a refusal saves nothing,** and a test without an answer keeps `refused` and `host_key_changed`. So nothing but a test that worked, or another login, lifts the stop.
- After a first good login, and when the login check finds a storage again that was away, the tasks for folders and space are asked for at once.

### The timezone

Everything that decides when something happens is in UTC: cron expressions, windows, the time of the automatic updates on a machine, billing periods and the days of the readings of disks. The setting `timezone` only says how times are shown and entered. Changing it starts no job and moves no run. A test compares everything that is due in two weeks before and after, and another one lists the only files that read the setting.

- **What is shown:** the setting that the owner saved at the top of Settings > General, or else `FLEET_TIMEZONE`, which the installer wrote. `getTimezone` in `src/server/timezone.ts` gives it, and `readOffsetMinutes` how far it is ahead of UTC.
- **Never use either of them, or `TZ`, to decide when something happens.** Also no `getHours`, `getDate` or `new Date(year, month, day)`: `compose.yaml` still sets `TZ`, which hides such a mistake on a machine, so the unit tests of schedules run with another `TZ`.
- **A schedule is converted only in the browser and for a text** (`src/shared/shiftTiming.ts`), with the offset of now, which the server sends with the schedule. `shiftTiming` moves the time, the window and the day together: Monday at 22:00 in Chicago is `0 4 * * 2` in winter and `0 3 * * 2` in summer. The server functions take and give UTC.
- **Days of the month:** a plain choice is the 1st to the 28th or the last day (`L` in cron), so the 1st at 02:00 in Tokyo is the last day at 17:00 in UTC. The day after the 28th and the day before the last one are not in every month, so `shiftTiming` gives null. The form then refuses it (`findDayProblem`). One that is saved already, because the timezone or the season was another, is shown in UTC and says so.
- **Summer time** moves the shown time of a schedule by an hour, because the rule stays where it is in UTC. That is meant so. The guide says it.
- **The first schedules** in `taskDefinitions` are times of day as they are in winter where Fleet was installed. `readFirstSchedule` converts them with the offset of winter of `FLEET_TIMEZONE`, so they are the same in every season and after every change of the setting. Always use it and never `first`.
- **Schedules of an older Fleet** were in the timezone. `keepSchedulesInUtc` converts them and the billing periods once, at the start of `web` or the worker, whichever comes first, and marks it in the setting `schedules_in_utc`. What has no exact form is an event that asks the owner to look at it. A backup from before is converted when it is put back.
- **It is read from the database each time,** with one prepared query, so a change works in `web` and in the messages of the worker at once. Each process says once which database: `followSavedTimezone`, in `getDatabase` and in the start of the worker. In a unit test that saves a timezone, call it yourself.
- **A saved value that cannot be read** counts as none, with one line in the log of each process.
- **Two things have a timezone of their own.** The automatic updates of the Fleet host, which Fleet never changes, are in `fleet_timezone` of `/etc/fleet/bootstrap.yml`. The System tab cuts days in the timezone that is shown, because the owner chooses a day there.
- **The control** is `TimezoneLine`, a list inside the sentence at the top of Settings > General. Settings > Schedules and the forms with a time of day name the timezone and that page. It saves as soon as a timezone is chosen and compares nothing, so the last choice counts. This is the only exception to the rule of the Settings pages, because it only changes how things are shown: decision 778. The page also names the timezone of the browser when it is another one, with **Use it**. Fleet never follows the browser by itself.
- **The list** (`listTimezones`) has the United States from east to west, UTC, and then all others by name, each with its offset of now (`describeTimezone`).
- **Names:** Node and Chrome still say `Asia/Calcutta` or `Europe/Kiev`. `findTimezone` in `src/shared/timezones.ts` gives the new name, which also every machine knows. The server accepts only that one, with its capitals. `FLEET_TIMEZONE` is corrected instead, such as `US/Central` or `america/chicago`, and only a name that does not exist stops the start.

### The pages of schedules

- `listSchedules.ts` in `src/server/schedules/` reads what the cards show, `changeSchedules.ts` checks and saves. Every task is on the pages by itself, with its minimum, its `maximum`, its `offWarning` and the tab of the machine.
- **The tag On or Off in the title** is the state of the schedule that the card is about: the default in Settings, the one that counts for the machine on its tab. Off is in the colour of a warning when the task has an `offWarning`. The name of the list entry says it too.
- **"Not on this machine"** is the tag of a task that Fleet always skips there, such as the benchmark on the Fleet host. The card then has only the reason, and nothing to change. `readAlwaysSkipped` (`alwaysSkipped.ts`) has the rules and the reasons, and the tasks give the same ones. Such a machine is also left out of the
  default in Settings: its next runs, its last run and the preview in the form. A reason that can pass by itself, such as a login that does not work, stays the result of a run.
- **A task that is off still shows its timing,** in the secondary colour: `description` never says "Off". It is the saved timing, which counts again once the task is on. The database refuses a row without one.
- **The icon beside the title** is a `GuideLink` with an `iconLabel`. `scheduleLinkOf` opens `guides/scheduled-tasks.md` at the part with the title of the task, so a new title needs the same heading there.
- **The next runs come from `listNextRuns` in `timing.ts`,** which asks the same functions as the scheduler. A test compares the two. Change them together.
- **A machine whose schedule equals the default has no row.** Saving the same values deletes it, so it follows later changes of the default.
- **The minimum of a cron expression** is the shortest time between two of its runs (`findShortestPause`).
- Only the plain choices can have a window. The form offers one only for tasks of machines, because one task has nothing to spread.
- A task that the machine keeps (`isKeptByMachine`) has no **Run now** and no next runs. Saving empties `applied_at`, and the card says "Not on the machine yet" or `apply_problem` until it is filled. The server function then calls `applyKeptSchedule`, which queues the job `apply_update_schedule`.
- **The form is in the timezone that is shown, and sends UTC.** A cron expression is entered in UTC, and the form says so. Its next runs are shown in the timezone.

### Notifications

`notify` → table `notification` → `sendNotifications` (worker, every 30 seconds, and within a second after a critical finding) → each address in the locked file `integrations/notifications`.

- **An address is an ordinary setting on the page, and a secret everywhere else.** `TargetCard` shows the saved one and uses `useSettingForm`, and `saveTarget` refuses a change when another address was saved since. Only `fetchNotifications` gives the addresses out, through `readTargetAccess`. Do not use either for another page: see "Keys of outside services" in `docs/security.md`.
- **Save sends nothing.** It deletes what was known about the address from before (`notification_target_*`), so the card says "Not tested" and waiting messages do not wait for the old pause. **Send a test message** goes to the saved address, so it is disabled while the field differs. A result that comes after another address was saved is not kept.
- **What goes alone:** what is critical, or has no severity. Warnings and notices wait for `writeDailySummary` (`dailySummary.ts`), which also has every open difference of `check_result`, machines whose checks have not worked for 24 hours, and
  critical messages that may not have arrived. A critical difference whose message was sent less than a day ago is left out. The message of a difference is the first critical one of the machine since `firstSeenAt`, so **call `notify` after the moment in `firstSeenAt`**, in the same transaction. When there is nothing to say, nothing is sent.
- **A warning is taken out of the outbox when a summary shows it.** One without room waits for the next. When a summary is given up, the next one has its warnings again: `sent_at` of a warning is the moment in the `dedupe_key` of its summary.
- **Never twice, so in doubt not again.** `sendMessage` tells apart `failed` (it surely did not arrive: no connection, or any answer but 2xx) and `unknown` (the connection was open and no answer came, or a proxy says so with 504 or 524). Only `failed` is tried again.
  This is why it uses `node:http` and not `fetch`, which does not say whether anything was sent, and has the address in some error texts.
- **Before each attempt a mark is saved** (`notification.deliveries`), so a worker that is killed in the middle leaves "may have arrived". It also remembers which address has a message that another one still waits for.
  Marks that are left are settled at the start of a run, so a run ends only when every address has ended.
  The addresses are read again before each message, because the owner can change them meanwhile. When the worker is stopped in the usual way, a message on its way gets 5 seconds for its answer.
- **The pause is one of the address, not of the message:** 1, 2, 4, 8, then 15 minutes, or what a 429 asks for, up to an hour. The oldest message goes first. One that an address itself refuses (400, 413 or 422) is marked `refused` in `deliveries`, goes behind the others, and has a pause of its own (`next_attempt_at`) while the address gets the others.
  Any other error of the server (`blame: 'unclear'`) can come from the address or from the message. After the third one for the same message, up to 5 others are tried right behind it, those first that were tried least. When one arrives, those that failed are marked `refused` and tried once more at once. The oldest is always tried first, so the order stays when the address was away. Only when it comes back between two of these requests, or fails at random, one message can overtake another. After 24 hours Fleet gives a message up.
- **Text from machines** loses its control characters in `cleanText`. For Discord every sign that formats, links or mentions gets a backslash, the text is only in an embed, and `allowed_mentions` is empty.

## Errors in the logs

The worker asks the log servers, and `web` only reads what it saved. `src/server/logs/` has the questions, the rules and what is saved, and `src/worker/logs/` asks.

**What is an error** is in LogsQL, in `errorQuery.ts` and nowhere else. VictoriaLogs runs it, so no pattern of Fleet ever runs over the text of a log.

- **A line of a container** is an error by the level that the app wrote: a field of JSON, then `key=value`, then a word near the start of the line. The priority that Docker gives is never read: it is 3 for all that an app writes to its error stream.
- A line without a level is **unclassified** and never an error. So are the lines of a stack trace after the first.
- **A line of the system** is an error with priority 0 to 3, and only when it comes from no container.
- **Known harmless lines** (`harmlessLines` in `errorQuery.ts`) are not among the errors. They are two lines that systemd on Debian 13 writes at each reload, because a virtual machine without AF_VSOCK cannot offer SSH over it. The whole text and the program must be the same, so another reason or exit status is an error as before.
  They are counted apart (`harmless`), the tab Errors shows their number, texts and reason, and they stay on the log servers. Add one only when it can never be the only sign of a fault (835).
- Docker cuts a line at 16 KB. Only the first part counts.
- The slow patterns run only on lines that have a word for an error in them (`mayBeError`). Keep it so: without it three million lines took longer than 30 seconds.

**Groups.** Numbers, IDs, addresses and times become placeholders such as `<N>`. Lines with the same text and service are one group. The service is the name of the container without the ending that Swarm adds, or `system/` and the program.

**A line that is stored twice counts once.** After a crash or a new address a machine sends lines again, and a log server keeps both. The questions count different `_time`, container, program and text (`countLines`), not lines. Two equal lines of one program in the same microsecond count once, which is rare and never makes a count 0. Never use `count()` for lines there.

| Work | What it does |
|---|---|
| `log_counts`, every 5 minutes | One question for each machine, four at a time, for errors, hidden ones and lines without a level in 24 hours. Saved as `log_counts` in `snapshot`. When a question fails, the last counts stay with their age and the reason. A machine without any line has no count, never 0. The reason for that is not shown once the errors were read after it, because then lines had arrived. When the last line is older than 15 minutes, or the server does not have the whole day, the tab and the dashboard say so |
| `read_log_errors`, when the owner asks | At most 50 groups, the latest first, saved as `log_errors` for one hour: the loop of the worker deletes them, so no schedule can keep them. Asks the 7 days before one day at a time whether a group was there. When a day fails, or the lines do not go back 7 days, the page says that it cannot tell. It can be another server than that of the counts, so the page says by itself when that one lacks lines |
| `log_silence`, every 5 minutes | Asks each server for the first and the last line of each machine, and what its store does with new lines (`readStore.ts`). Judges `logs_silent`. It does not fail when no server responds: the checks and the finding say so. **Check now** asks for it too |

**Which server answers.** One server, never the sum of both. Only one that has lines of the machine is asked. First one that got a line in the last 15 minutes and has as old lines as the other, then one that has only newer lines, as after it was set up again, then one that gets nothing any more. The next one is asked when an answer fails or is of no use.

**Which machine.** By `_MACHINE_ID`, which is `id` of `system.machine_id` in the saved `fleet-audit`. Without it, or when two machines have the same, Fleet says so and counts nothing.

**Silence.**

- **How long it takes:** more than 15 minutes after the last line that arrived, at the next look, so up to 20 minutes with the first schedule. After a log server was away or its disk was full, it is a witness again 15 minutes after the first good look, so up to 25 minutes after it works again. Until then a machine that is cut off from only that server stays "ok" (`KNOWN_ISSUES.md` 598).
- Each server has its own difference (`logs_silent|<machine of the server>`). Any line counts as a sign. A quiet machine writes one every 5 minutes (`logSignText`).
- **Each server is a witness of its own.** One that is away or stores no new lines, and one in its first 15 minutes after either (it first gets what waited), says nothing about the machines (`storesSince` and `answersSince`). A store that received lines and has none of today may be refusing them, and is no witness from the first look on: what was open about it stays, and nothing new comes. It takes nothing from what the other server says. Only when no server is a witness is the check unknown, with the reason and since when.
- **What is wrong with a server** is a finding on the machine that it runs on. Not responding for 15 minutes is a warning. At least three failed looks over an hour or more, without a calm hour between them, are critical, whether it was away all the time or comes and goes (`trouble` in the snapshot `log_server`). With a schedule of 15 minutes or more the calm time is twice the longest pause between looks. That is the same finding with another value, so the owner gets one message. It ends after the calm time, and trouble after that is a new message.
- **A store that discards the lines of today** says so nowhere: the warning is only in its own journal, and the senders get HTTP 200. Fleet finds it by three signs together: between two looks it went on receiving lines (`vl_rows_ingested_total`), it has none of today in UTC, and those of the 7 days before did not become more. After an outage over midnight they do, because the machines send first what waited. That takes two looks. Not judged in the first 15 minutes of a day or after an outage, or while the disk is full. Critical, as is a disk that is too full to take lines. Both findings end an hour after the store takes lines again, or after twice the longest pause with a slower schedule, so a disk at the edge is one message.
- Lines with a time in the future are counted on each server, from 10 minutes ahead. A machine with such lines has a warning, because its silence could go unnoticed until that time has passed.
- A machine is expected to send when `vlagent` is set up there, when it sent in the last day, or when it has an open finding about it. So turning off `vlagent` never ends one. One that is away, that was away at a look in the last 15 minutes (`log_absence` in `snapshot`), or on which a job worked in the last 15 minutes, gives no new finding.

**Hiding.** A rule in `log_ignore_rule` has the exact text of a group, for a service on a machine, a machine, or all. The server takes only a text that is in the saved reading, so nobody types a pattern. The page leaves out the group at once, and the counts are made again.

**No text of a line** goes into an event, the output of a job, a message or the log of Fleet.

### The panel Notifications

Beyond the spec, asked for by the owner (750). `src/server/notifications/panel.ts` reads it, and `src/functions/notifications.ts` has its server functions: `fetchUnreadCount`, `fetchNotificationPanel`, `markNotificationRead`, `markNotificationsRead` and `dismissNotification`.

- **From Fleet:** the newest 100 rows of `notification` that were not dismissed, whether or not an address is set up. **Every caller of `notify` is shown there,** so its `title` has to say on one line what it is about, and `body` must not be empty. `expectReadableEntries` in `tests/readableEntries.ts` checks that: call it in the test of a new caller.
- **This session:** what `useToast` showed since the page was loaded, in the memory of the browser (`sessionLog.ts`), at most 100, each with the machine that it is about, for the links in it. What is unread stays beyond that. A reload empties it. Notices of `ConnectionNotice` that stay until their reason ends are not in it.
- **What is still open is worked out when the panel is read,** from `check_result` (`listOpenLines`), and the text of a line is made then. `notification.findings` says which findings a message told about, each with its `firstSeenAt` and a hash of its ID, because an ID can have the serial number of a disk in it. One that ended and came back is open since a later moment, and has a message of its own. One that only changed is still the same: `compare` keeps its beginning in `openSince`.
- **Messages of 0.3.0 and before have only their text** (`findings` is null). `listTold` takes their findings from it: the value of a finding never changes its words, so it still ends the line. A line whose finding is open is left out of the body, because **Still open** says it in today's words.
- **What was told before the panel existed is no news, unless it may still be so.** `startPanel` (`startPanel.ts`) marks the rest as read, once for each database, when `web` or the worker starts. Unread stay messages with a finding that is open, outages that last, and others of which nothing says whether they are over.
- **An entry with an open finding cannot be dismissed.** `dismiss` asks again in its transaction. Findings of a machine that Fleet does not check any more are not open.
- **Fix it is the `FixButton` of the page Checks,** with the same preview and the same jobs. Nothing in the panel starts a change in another way.
- **Reading and dismissing touch only `read_at` and `dismissed_at`,** which the sender, the daily summary and Settings > Notifications do not look at.
- **The number on the bell is in no loader,** so no page waits for it. The browser asks for it after the page is there, then once a minute, and after each change or job as everything else. The panel itself is read when it opens, and every 30 seconds while it is open.
- The panel closes when another page opens (`onBeforeNavigate`).

## Checks

After each audit Fleet compares the machine with what is expected of it. The code is in `src/server/checks/`, and what needs a network in `src/worker/checks/`.

1. `readMachine` has the audit, or the reason why there is none. `lookFromOutside` then tries the public addresses, also after a failed login, because everybody else may still reach the machine.
2. The reader `readers/checks.ts` calls `saveResults` in the transaction of the audit. It asks one **judge** for each key of `checkDefinitions` (`judges/`), which gives an `Observation`: the items that are there, why something could not be read (`problem`), and
   what nobody looked at (`notChecked`). A judge that gives null says that the check does not apply, and its row goes away. That is for what the owner or Fleet decided, never for what a machine does not say.
   One that misses what the check is about gives `notThere`.
3. `compare` holds the items against `expected_state`. One item that differs is one `CheckDifference`.
4. Everything critical that is new in this run becomes **one** row of `notification`, whatever the number of checks, with the list of its findings. The history of the machine gets `check_changed`.

`quick_check` does the same every hour with two sections of the audit (`ssh` and `firewall`, and `proxmox` of a node, and `recovery` of another machine) and the keys that have `isQuick`: public SSH, and the firewall being on.

**How a finding is said.** `title` is what is right, and only the list "As expected" and a check without a finding show it. `problemTitle` is what is wrong. Every check needs both, and a test compares them. `describeFindings` in `findingText.ts` makes the lines for the messages, the panel, the daily summary and the history from `problemTitle` and the saved values, and `describeFound` the value on the page.
All ports of public SSH are one line. **Change words there and never in a judge:** the values are compared with the next check, so a new word in one opens every finding again that the owner accepted. `tests/unit/updateFrom030.test.ts` runs the checks on a database that the code of 0.3.0 made.

**A container that is named `dokploy-traefik` but has another image** is another finding than Traefik (`nameContainer` in `judges/exposure.ts`), so it also alerts long after its ports were expected. Its text says only that the image is not known to be Traefik, because Docker gives an ID for an image whose tag has moved. **Fix it** stops it: `fleet-remove-access` looks at the image that the container was started from, and the commands for the Fleet host (`describeCentralFix`) let the owner look first. Every other container is known by its name alone.

**The time program of the system is no listener** (`isAskingForTime`). While `systemd-timesyncd` waits for an answer, `ss` lists its port like one that listens. It is left out only on a changing UDP port, and only with the right program and unit.

**A machine whose setup failed is not checked,** because the expected state is saved at the end of a setup. Its tab **Checks** says so, and whether public SSH is open (`UnfinishedSetup.tsx`).

**"Someone may have broken in"** is said only for what got worse (`mayBeBreakIn` in `breakIn.ts`): something new in a list that was reviewed, and public SSH that was closed before. Without a lockdown, and for what was there at the first check of a machine, it is not said.

**Whether public SSH was ever closed** is in `src/server/ssh/publicSshHistory.ts`, and in a row of `snapshot` that never goes back from `closed_before`. `updatePublicSshHistory` judges it with each new result of `ssh_public_ports`, before the other checks. It is only about the ports 22 and 5822, open to the whole internet. Another port, a rule for one address and what the owner accepted play no part in it.

- `never_closed`: an unbroken row of checks that all found port 22 open to the internet, from the first check that could look. The machine says that it has no mark of a lockdown and no copy of one.
- `closed_before`: anything that breaks that row, for good. The row of `snapshot` has the last state of each sign (`signs`): the rules of the firewall for each of the two ports and address family, whether SSH listens there, and each address that was tried from outside. One sign that ever changed between open and closed is enough, and a refusal or silence is closed. Only 5822 that opens while port 22 was open all the time breaks nothing, because that is a step of the setup. An address that was never tried counts as silent before when every other one of its family was. What also breaks it: the mark, a job that began to close public SSH (`saveClosing`, and `mayHaveChanged` in the saved row of the lockdown), a finding about port 22 that ended, a port that answers although the machine says that it is closed there, and a result of an older version without port 22 open.
- `not_seen`: the machine has no mark, but nobody could look yet whether SSH is open. A message then says that Fleet has never seen it closed, and has no word of a break-in only if it is from the first check.
- `unknown`: everything else, treated as closed before. Also every Proxmox node, whose firewall leaves no mark.

**A lockdown that the machine undid by itself breaks nothing,** but only when the undo is recorded. `last_run` of `fleet-rollback` has to say `restored`, `was_unconfirmed`, and the same `saved_at` as the change. Anything else counts as closed before, also an older `fleet-rollback`, which does not write `was_unconfirmed`.

- A check that finds SSH closed while the undo is armed decides nothing (`isWaiting`). It keeps the row and the open finding as they are, saves `waitingFor`, and the check says that the change is not confirmed yet. The next check compares `waitingFor` with `last_run`. Without that record the open ports are told as opened again.
- The copy for `fleet-restore-ssh` stays after an undo. With the same `saved_at` as the recorded undo it is no copy of a lockdown.
- A job takes back its `saveClosing` when it saw the whole undo itself (`takeBackClosing`), unless a check came between. A job that was cancelled or cut off never does, so its machine counts as closed before although the undo is recorded.
- While a check waits, the next one has to read `recovery.undo`. When it cannot, that counts as no record.

What could not be read or tried is no sign: a login or a look that failed neither proves nor breaks anything. In doubt the rule is loud, so one look without an answer makes a machine "closed before" that never was.

**It chooses words and hides nothing.** While it is `never_closed`, the finding stays critical, as section "Scheduled checks" of the spec wants. The title is "Public SSH was never closed", with how to close it and without the sentence about a break-in. Other open ports have a line of their own ("Public SSH is open").

- `ssh_listening` leaves out port 22 of the system's own SSH server only while `ssh_public_ports` itself has port 22 open to the internet, open or accepted (`saysPort22` in `saveResults.ts`). What was accepted does not count once the check shows it open to fewer, or its rule closed. When that ends, this finding is there again. On a machine that counts as closed before, both stand side by side, except where one message said both while it was `never_closed` and nothing ended since.
- **Closed and open again is news, also when the finding could not end in between** (`reopened`): a sign that went from closed to open, a job that closed it since the last check, a new mark, or a machine that was `never_closed` and has only the copy of a confirmed lockdown left, because someone opened it with `fleet-restore-ssh` before any check. This does not end what the owner accepted (issue 591). The open ports are then told again with the sentence about a break-in.
- **What the owner accepted stays accepted** until a whole check found nothing of it, as for every check (`forget` in `compare.ts`), or found it open to fewer than everybody (`withoutNarrowed`). Silence from outside alone is not enough while the rules of the machine still let everybody in, or while something could not be tried. Each job that closes public SSH asks for a whole check when it ends.
- **Only a wider opening is news** (`isNoWider` in `compare.ts`). A port that was open to everybody stays the same finding when a smaller source appears or goes beside that. This happens each time Tailscale stops or starts: its own rules refuse `100.64.0.0/10` elsewhere, so only while it runs does `fleet-audit` name that range too. A value that was accepted for some sources loses each source that is gone, so that one is news when it returns.
- What to do is `advice` of the check (`describeAdvice`), made when the page is read and never saved.

**An older `fleet-audit`** does not say everything that Fleet asks. Each check that misses something says so with the same sentence. If the version is the one of Fleet, the check names what is missing instead. For an older one, `audit_program` is the one finding with what to do. It compares the version with the one in `bootstrap/`, and is open only when a check missed something, so a new version alone is no finding.

**Two kinds of checks** (`appliesFrom`). `always` is a rule that holds everywhere, such as "UFW is on": `expected_state` has only the exceptions that the owner accepted. `reviewed` is a list, such as the users: before somebody said what is
expected, the state is "not reviewed" and nothing alerts. A machine that Fleet sets up gets its lists at the end of the setup (`finishSetup`). For others the owner accepts them once. An empty list that was read completely needs no review, because nothing can hide in it.

**What a setup found and Fleet did not make** (`src/server/checks/reviewLists.ts`) is expected, so a later change alerts, but it is "not reviewed" until the owner has looked. This holds for `ssh_keys`, `accounts_logins` and `accounts_sudo`:

- `markForReview` gives such an item `review: 'needed'`. Items with the origin `fleet` and what every Debian and Ubuntu has (`builtIn`) get none. For a setup by 0.3.0, which marked nothing, `readWithReview` decides the same when it reads, also when the owner had accepted one thing in the list.
- The database status stays `ok`. Only `stateOf` in `readChecks.ts` makes `not_reviewed` of it, and no message is sent. What a setup did for Dokploy is not asked about.
- `readOrigins` says where a line comes from: cloud-init by its file in `/etc/sudoers.d`, the initial user by the logins of the setups, and whether a user has a key and becomes root without a password. The step `finalize` writes the same lines to its output and names the review in its note.
- A line that the owner unticks leaves the expected state and becomes an open finding, so **Fix it** works. Nothing is removed automatically, and no message is sent, because the owner just said it. `isRejected` in the finding keeps every job of Fleet, also a first setup, from making it expected again. When the value of the line changed since the setup, the finding about it gets the mark.
- Such a finding has a title of its own (`rejectedTitles` in `findingText.ts`) and no sentence about a break-in: a judge puts that in `advice` of the item, and `compare` leaves it out. Once the value changes, `hasChangedSinceReview` brings back the usual title, the sentence and a message.

**Lists to review are one line per machine** (`splitChecks` in `checkText.ts`), with their number. The dashboard has the number as a reason (`tasks` in `health.ts`), which never changes the status of a machine.

**`ok` is said only when everything was read and nothing is open.** What follows from that:

- **What was there before and is not there now is unknown, never fine.** Who breaks in could take away UFW, a program or a unit to end a finding. `settle` in `saveResults.ts` is the one place that decides what `notThere` means, for a check whose whole subject is gone. For a part of it the judge says so with `problem` or `cannotTell`: without an earlier result nothing, and with one the check is unknown and its
  open findings stay until the owner accepts them. Where nothing was open, the row goes after 90 days, or at once when another check says that the thing is gone (`saidBy`, such as `firewall_on` for the rules of UFW). `saidBy` does not count when `fleet-audit` does not look for the thing at all. **This is expected** on such a check (`isNotThere` in `check_result.actual`) ends it and adds nothing to `expected_state`, so the same fault is news when the thing comes back.
- **Checks end only with `endChecks`.** It writes the event "No longer checked" when something was open. The code for TrueNAS and SFTP storage uses it too, such as after the owner removed a key. Never delete rows of `check_result` in another way, except in `leaveHome`, which keeps them for the next gateway.
- A finding ends when somebody looked again and it was gone, never because nobody looked. `cannotTell` of an observation names what an answer says nothing about. For ports, `answeredAt` in the finding has each address and port that answered, and it ends only when each was tried again.
  `listPortsThatAnswered` therefore puts these ports in every look, also in the quick one.
- After a failed login the state is `unknown`, and open findings stay with `last_known_*`. After 24 hours the page and `listFindings` have a warning, one for each reason and not one for each check.
- "Not checked" is shown when only the look from outside is missing, or when a machine started less than 10 minutes before the check and its clock is not synchronized yet. `services_clock` is in the whole check only, every 6 hours, so a finding from right after a start stayed that long.

**When it is said again.** A finding is new when no open one has the same ID and value, or the same ID and `state` where both have one. So a second user is news while the first is open. Something accepted that goes away is forgotten: a user, a key or a sudo rule at once, a program, container or port after 24 hours, because services
restart. Rules of the firewall are never forgotten: one that is missing is a finding itself. Something that only follows from what was told before is not told again: what the machine says about a port that is known to be open to the internet, and ports that answer while the firewall is known to be off. The page shows
them all the same.

**This is expected** (`acceptCheck`) gets the marks of what the page showed. A mark is a hash of ID and value, so a thing that changed or came meanwhile is refused and nothing is accepted.
Only what the last answer showed (`actual.items`) goes into `expected_state`. A finding that is open although nobody can see it any more just ends, and is news when it comes back, because it can be worse then or about another thing. While the machine gives no answer at all, what its last answer showed
still counts as seen.

**After a job of Fleet** `adoptOwnChanges` (`src/server/checks/adoptOwnChanges.ts`) puts into the expected state what the job made, and nothing else. `listOwnChanges` says for each kind of job what that is:

| Job | What it may bring |
|---|---|
| `set_up_machine` | Fleet's own key and user, and the rules that the role `firewall` wants on this machine |
| `lock_down_machine`, a fix with the role `firewall` | The rules that the role `firewall` wants |
| `change_firewall`, a fix with rules | Exactly the rules that the preview named as added |
| `set_up_proxmox_node` | Fleet's key and user, and rules with the comment `fleet`. Its firewall is another one, whose list is not known here |
| `register_in_dokploy`, and `set_up_machine` when it did that step | Exactly what Dokploy needs, by value and not by who made it (`src/server/checks/dokployChanges.ts`): the key whose fingerprint the job saved, your user in the group `docker`, the ports 80 and 443 of `dokploy-traefik` while its image is the official `traefik`, also as seen from outside, and the ports of Docker Swarm |
| No job: `install.sh --lockdown` on the Fleet host (`listLockdownOfInstaller`) | Nothing. While the machine says that it is locked down, Fleet's own rules for public SSH may be gone, and what was loaded for them. Every other rule that is gone is a finding, and so is every new one |
| Every other job, also `preview_change`, which has the same parameters and only looks | Nothing |

- **Only a job that succeeded counts,** because that is after the undo was confirmed. A check that runs while the undo is armed finds the rule and calls it a finding. The check after the job takes it back, because the finding is not older than the job.
- **What was a finding before the job began is never its work.**
- **A comment proves nothing.** Everybody with root can write `fleet`. So the rules are compared with `listFleetRules` (`src/server/firewall/fleetRules.ts`), which has the list of the role a second time. A test compares it with `vars/main.yml` of the role.
- **What is loaded follows the rules.** A loaded line is expected when it is made of a rule that was just adopted (`isMadeOf`), and is not expected any more when its rule was removed (`mayBelongTo`). Findings about other rules do not matter for that. After a job with the role `firewall` the lines for UFW's logging are expected too, and lines of rules that let something in, or of a rule that the role took away, may be gone. Every other loaded line stays a finding: one in `ufw-before-input` can open SSH and is in no list of rules. 
- **Ports 80 and 443 that respond from outside** are expected only when the machine may have them open (role `app` or `prx`, not at home), such a job succeeded, and the container `dokploy-traefik` has that port at this check. The job can be older than the check before, because the first look over IPv6 can come long after it. Any other port is a finding, and so is one of these while something else has it. After that, another program on them is a finding of `exposure_containers` or `exposure_programs`. When the first check after the job cannot read the containers, the ports are told once (issue 595).
- **The order of the rules** (`orderOfRules.ts`) is that of the list in the expected state. Two rules can stand wrong only when one packet can fit both (`canFitBoth`) and one of them lets it in and the other does not. The finding names them in words. It is made in each check by `judgeOrder` and never saved as expected.
  A rule that a job added gets its place among the others (`placeRules`), and nothing changes among those, so the finding ends when the owner puts them right. Only **This is expected** on that finding takes the present order.
- **The files of UFW that the role `firewall` writes are proven by what is in them** (`ownFiles` in `ownFirewallFiles.ts`). Fleet fills in its own templates for this machine, and expects a file that is the same to the last character, unless the owner rejected that very content. No job is needed for that, so it also holds after the installer and for a finding from before.
  `before.init` and `after.init` are whole files of the role. In `after.rules` and `after6.rules` it has a block at the end of the file of the package, so Fleet knows that file too (`packagedUfwFiles.ts`), and any other change in it stays a finding. The price is issue 594.
  A template with something that `fillTemplate` does not know proves nothing. `tests/unit/ownFirewallFiles.test.ts` fills in all of them and compares the list with the tasks of all roles, so a role that writes another file there fails the test.

A new job that changes a machine needs a place in `listOwnChanges`, or its work alerts.

**After SSH answered from outside** the state of the machine says "open" until a later look says something else (`src/server/ssh/lockdownState.ts`). A port that was refused (`refusedPorts`) makes it "not known" in the same way, because something answered. Two looks change that:

- A full check that logged in, that found nothing on the machine which lets SSH in, and that got no answer on every port that was open or refused (each has to be asked), makes it closed again (`saveClosedAgain`). That is what a job that closes public SSH needs too.
- A look that got no answer, without that proof, stores `silentAt`. The page then says "not known", with the time, and the warning on the dashboard says that SSH was open. It is never called closed, because silence can have other reasons.
  The daily look alone does not end this, also when the login works again: it does not log in, so it cannot know what the rules on the machine say. The daily full check or **Check now** does.

**Check now for the Fleet host** reads the file that `fleet-audit` writes there once an hour, and says so with the time of the last run and the next. Fleet does not start it: the request files that the machine accepts are only those for a version and for a backup of Pulse. `sudo systemctl start fleet-audit` does it at once.

**From outside.** The worker has no IPv6 and cannot see its own machine from outside. Both are asked of the machine that the owner chose in Settings > Checks (`askOtherMachine`): a fixed Python program goes over SSH as the admin user, without sudo, with the targets as JSON. Its answer is checked with Zod, and only
targets that were asked count. A target that it left out is a problem, never "closed". Tried are 22, 5822, 80, 443, 3000, 8006, the ports that the audit names and those that answered before, at most 300. It happens only with `NODE_ENV=production`.

**The checks of updates have no days of their own.** `judges/updates.ts` and the page Updates both call `findUpdateProblems` (`src/server/updatesOfMachines/updateUrgency.ts`), and take since when a machine updates itself from `judgeAutomaticSince`. A test compares the two. Old lists of packages make the check `unknown`.

**All checks.** `checkDefinitions` in `src/shared/checks.ts` is the list that counts, with the title of each. Look there before you add one:

| Area | Severity | Checks, and what **Fix it** does |
|---|---|---|
| SSH | critical | `ssh_public_ports` (`close_public_ssh`, quick), `ssh_listening` and `ssh_logins` (`run_sshd_role`), `ssh_keys` (`remove_key`, reviewed), `ssh_setup_key` (`remove_setup_key`) |
| Firewall | critical | `firewall_on` (`run_firewall_role`, quick), `firewall_defaults` and `firewall_docker_rules` (`run_firewall_role`), `firewall_rules` (`run_firewall_rules_role`, reviewed) |
| Firewall | warning | `firewall_package_guard` (`run_firewall_role`). Only where public SSH is closed |
| Exposure | critical | `exposure_from_outside` and `exposure_programs` (nothing, reviewed), `exposure_containers` (`stop_container`, reviewed), `exposure_home_ports` (nothing) |
| Accounts | critical | `accounts_logins` and `accounts_sudo` (`lock_user`, reviewed) |
| Tailscale | warning | `tailscale_ssh` (`run_tailscale_role`), `tailscale_connected`, `tailscale_tag` and `tailscale_key` (nothing) |
| Updates | warning | `updates_security` (`install_updates`), `updates_automatic` (`run_automatic_updates_role`), `updates_restart` (`restart_machine`), `updates_support` (nothing) |
| Services | warning | `services_fail2ban` (`run_sshd_role`), `services_docker` (`run_docker_role`), `services_pulse_agent` (`run_pulse_agent_role`), `services_clock` (`start_time_sync`), `services_journal` (nothing), `audit_program` (`run_audit_role`) |
| Hostname, DNS | warning | `hostname` (`set_hostname`), `dns_names` (`update_names`) |
| Performance | warning | `benchmark_results` (nothing). Judged only after a benchmark, never by a full check |
| Recovery | notice | `recovery_restore_ssh` (`run_firewall_role`). Not while the program is missing on a machine that was never locked down, because the lockdown installs it |
| Storage | critical | `truenas_pools` (nothing) |
| Hardware and filesystems | critical | `hardware_disks`, `hardware_disk_tests`, `hardware_raid`, `hardware_filesystems`, `hardware_read_only`, `hardware_disk_errors` and `hardware_memory` (nothing) |
| Hardware and filesystems | warning | `hardware_temperature`, `hardware_crashes` and `hardware_scrubs` (nothing) |
| Storage, TrueNAS | warning | `truenas_disks`, `truenas_replication`, `truenas_alerts` and `truenas_access` (nothing) |

The severity here is the one of the check. A judge gives each item its own, which can be another one, such as a warning for a pool that is only degraded. The action is the usual one: `resolveFinding` can choose another for a single finding, or say that Fleet cannot do it.

**To add a check:** a key in `checkDefinitions`, a judge in `judges/index.ts`, and a case in `tests/unit/checks.test.ts`. Give items IDs that stay the same (`makeId`, and `portId` for everything about a port), and pass every text of the machine through `showText`.

- **`isQuick` works only for what `quickCheck.ts` reads:** the sections `ssh` and `firewall`, and the look from outside. A check of anything else needs its section there too.
- **A finding that gets more severe is told only when its value changes too.** `isSame` in `compare.ts` compares the ID and the value. So put into the value what makes it worse.
- **A check that a task of its own judges,** as `home_ports_check` does for `exposure_home_ports`:
  1. Put its key into `ownTaskCheckKeys` in `src/shared/checks.ts`. Otherwise every full check judges it too, without what the task knows.
  2. Give `Subject` (`observation.ts`) a field for what the task found, which is null everywhere else, as `homeLook` is, and let `readSubject` (`subject.ts`) take it, with null as its default. The judge reads it.
  3. In one transaction of the task, make the subject with `readSubject` and call `saveResults(transaction, subject, { keys: [<the key>] })`. `saveLook` in `src/worker/home/checkHomePorts.ts` is the example.
     Judge only machines of `listCheckedMachines`, and one that left that list only while it still has a result.
  4. No full check ends this result any more. When the check stops applying to a machine, save once more with a judge that gives null, or call `endChecks` and delete its row in `expected_state`.
  5. Ask for the task in **Check now** (`checkNow`), when the owner expects that. For the schedule see "A scheduled task" below.

### The health of the hardware

Fleet only reads, and never repairs: no `fsck`, no scrub, no change to an array. Each critical finding says to check the backup first.

1. `kernel_check` and `hardware_check` read one section of `fleet-audit` each (`src/worker/hardware/readHardware.ts`). For the Fleet host they read `latest.json`, and are skipped while the program there is too old to have the section.
2. `saveHardware` (`src/server/hardware/hardwareSnapshot.ts`) keeps the answer, and works out what one look cannot say: by how much a counter grew in 7 days, and a restart while no job ran and that `install.sh` did not ask for (`kernel.boot.started_by_setup`). The first look only sets the start. A machine that may be switched off has no finding for a restart.
3. `judges/hardware.ts` judges the ten checks from the section and that history.

- **A number that grows is not in the `value` of a finding.** The value is part of its identity, so it would be reported again each time. Counts are in `meaning`. Where a finding has a `state`, only that counts and not the value. An array has the number of its working disks in both, and a filesystem or pool that counts errors has how many digits the count has, and its state, in `state`. So an accepted "5 of 6 disks work" does not cover 4 of 6. Beside it, `harm` says how bad it is, in numbers, and of which disk or array (`of`): when it is the same one, a number is lower than before and none is higher, the open finding changes without an event or a message. What was accepted is then lowered too, so it is news when it gets worse again. **Neither has a serial number,** because the first goes into events and messages and the second into the daily summary. The tab shows the serial number beside the disk.
- **What disappears is a finding.** What fails completely is not in the answer at all. The snapshot has every array, every ZFS pool, and every disk **that once said something about its health** (`parts`), and one that is missing from a whole answer is reported until the owner accepts it. A disk without SMART, such as one of a virtual machine, is not kept and never reported as gone.
- **What makes a thing the same one:** the serial number of a disk, the UUID of an array and the GUID of a pool. `assignReferences` finds the known part for each, and that `reference` is in the `id` of every finding about it. The name in Linux is in the text only: `state` of a finding says what is wrong without the name, and with the same `id` and `state` it is no new finding.
- **Two disks with one serial number** count as two, the one with the same name first. When one of them is gone and any of them was failing, that is critical, because nobody can tell which one it is.
- **Fleet says "cannot tell" instead of "gone"** (`unclear`) when something is there that does not say which one it is: a disk that gives no answer and has another serial number in Linux, or an array without its UUID. A disk that always was there like this (`strangers`) hides nothing. Of disks without any serial number only the count is known: while it does not grow, none of them is the lost one. When only one array is missing and only one does not say its UUID, they are the same.
- **What could be read before and cannot be read now is unknown, never fine.** A check whose source is gone gives `notThere`. For a check with two sources, `readAgain` in `judges/hardware.ts` makes a problem of one that was there in the last 90 days (`readAt`), and after that the findings that came from it still stay open. While the messages of the kernel cannot be read, Fleet forgets none of them. A place that is not mounted any more, and a value that a disk does not give any more, end nothing either.
- **One disk that gives no answer says nothing only about itself.** Its IDs are in `cannotTell` and the reason is in `notChecked`. As a `problem` of the whole check, a disk that can never be read would keep every finding and every acceptance of the other disks for ever. One that answered before and has not for 24 hours (`silentSince` of its part) is a finding of its own. The same holds for what is `unclear`.
- **A filesystem that is not mounted keeps its place** (`places` in the snapshot) while there are messages about it, because a message names only the device. Its counter cannot be read then, so the finding has `isStateUnknown` and keeps the `state` that it had.
- **A command on a page has every name from a machine through `shellQuote`** (`src/shared/shellQuote.ts`), and is left out when `showText` would change the name.
- **The messages of the kernel are read on from a position** (the cursor of the journal), from the oldest to the newest, for at most 30 seconds. What does not fit is left to the next look. Nothing counts twice and nothing is left out:
  - Fleet keeps the cursor in the snapshot, saved in one transaction with what was read, and sends it with the next look (`--kernel-after`). When an answer is lost, the next look begins at the same place. **Nothing is written on the machine for it.**
  - The Fleet host goes on from its own last result and repeats its looks of the last 7 days (`kernel.log`). `findNewLooks` takes those that come after the cursor of Fleet.
  - `addKernelLog` keeps what each look found until 7 days after the last message, and `kernel.messages` is the sum. Only the clock of the machine counts here (`generated_at`, and the moments in the journal).
  - When the journal does not have the position any more, the look begins anew with the last 7 days. `findLost` keeps what was gone before Fleet read it as `lost`: from the last look, not from the last message, to where the journal begins now. So a quiet machine loses nothing when its last message is deleted.
  - **Where a file of the journal is damaged, `journalctl` stops as at the end, with code 0 and without a word** (seen with systemd 255, after overwriting 4 KB). `read_over_damage` in `fleet-audit` therefore compares with the newest message, goes on behind the damage, and gives the time between as `gaps`, which also count as `lost`.
  - A look that failed counts as behind. An answer that asked from another position than the saved one was overtaken by another look and is left out.
  - Of each kind of message the newest 500 are kept (`mostSightingsOfKind`), so that programs which are stopped for lack of memory cannot push out an error of a disk. When some had no room (`cut`), the checks of that kind say so and end nothing.
  - The checks note what is not read. After 6 hours behind, or with something lost, it is also a finding: "Some messages of the kernel were not read".
- **"Became read-only" ends when the filesystem is mounted again.** `/proc/mounts` alone does not tell it: ext4 and XFS can still say `rw` there after they stopped themselves (seen with Ubuntu 24.04 and Debian 13). So the message of the stop counts until a message of a mount, a restart, or until all its mounts were shown as read-only and are not any more. "re-mounted" proves nothing: with Linux 6.8 `mount -o remount,noatime` works on a filesystem that stopped itself, and still nothing can be written.
- **Two sources for one check** (`judgeFromEither`): memory and heat are judged from the messages of the kernel and from counters or sensors. One that cannot be read does not hide the other.
- **A check that a machine cannot have is absent,** such as the one for disks on a virtual machine. The tab then says "The hardware is managed by the provider", and what nobody can see there.
- **Read-only** counts when `/etc/fstab` wants the place writable, or when the filesystem stopped itself. Findings from messages of the kernel end 7 days after the last one.
- **The message for the provider** is made by `describeHardware`, only for a machine at a provider. It has the serial numbers on purpose. Fleet does not send it.

**Self-tests** (`src/worker/hardware/testDisks.ts`): the worker reads the disks, and then starts the transient unit `fleet-disk-test` on the machine and logs out. The unit tests one disk after the other, and looks before each whether another test runs or an array or ZFS pool is at work. `hardware_check` reads the result from the disks.
None is started on a disk that sleeps or says it is failing, on a machine that Fleet only watches, or on the Fleet host, whose tab has the commands instead. A restart of the machine ends the unit, and the disks that were left wait for the next time.

## Fixes

**Fix it** on a finding and every change on the tab Firewall go the same way: a job looks at the machine and changes nothing (`preview_change`), the owner sees the answer in `PreviewDialog`, and a second job makes exactly that (`fix_check` or `change_firewall`).

**What the owner can do with a result is decided in one place,** `src/server/checks/checkActions.ts`. The pages show **Fix it**, **This is expected** and the button for the checks of a firewall by it, and the server functions refuse by it. `findFixProblem` asks it for a finding: when a fix starts, when its preview is confirmed, when such a job is run again, and for DNS names, whose job keeps the finding in its parameters. Never decide it in a component alone.

1. `startFix` (`src/server/fixes/startFixes.ts`) finds the open finding by its mark. `resolveFinding` makes a `MachineChange` of it, from the saved audit, or a reason with commands for the owner. The three kinds are a role of the setup with its tag (`fixTags`), rules of
   the firewall, and one user, key, container or SSH server to take away.
2. `findChangeProblem` refuses the Fleet host (its commands are in `centralCommands.ts`), a Proxmox node, a machine that Fleet only watches, and one without a proven login over the tailnet. **A machine that is reached only through the home gateway is refused:** the change could not
   prove the way in that has to stay. A machine at home that is in the tailnet itself works as any other. The job asks the same again when it starts.
   For a change of rules `findRuleProblem` judges the rules as they would be afterwards, before any job starts, and also for the commands of the Fleet host. `compareWaysIn.ts` is the same calculation as in `fleet-firewall-rules`, and both are tested with one table, `bootstrap/roles/firewall_rules/tests/results.json`. The machine judges again by its own rules.
   **No component makes a command that changes who gets in.** Adding, removing, the order of the rules, loading the files of UFW again and turning off a user of the first login: each comes from the server after the same judgement (`findRuleProblem`, `findOrderProblem`, `findReloadProblem`, `findFirstLoginProblem`), or as a refusal that names what is in the way. A refusal has no command for the change itself, only at times one that has to come first.
   `tests/unit/commandsInTheBrowser.test.ts` looks for such commands in browser code. Nothing on the Fleet host judges a command again, so there is no command while the rules, the settings of UFW or of the SSH server are not known, or at home the network, and the text has the time of the answer that it goes by.
   **What is loaded can differ from the files.** The UFW of Ubuntu 24.04 and 26.04 writes the file of the address family that changes, and then loads the files of both, with every delete and with every rule that goes in front. Others only take the line of the rule away. So `findProblemOfDeleting` wants both to do no harm. For every delete, also of a rule that is not about SSH, it compares the files afterwards with what is loaded now, also after each single delete when the rule is there for IPv4 and IPv6. And for a rule about SSH it judges the loaded lines of UFW's own chain without those of the rule (`readLoadedWays`). Of two lines that are the same the first goes, as with iptables, whichever rule made it (`leaveOut`). Where a line says more than a rule can, or jumps to a chain that UFW does not make, Fleet takes the worse answer: for whether SSH opens it lets in everybody that it could, and for the owner's way in it lets in nobody. A rule about SSH that refuses can go only when these lines leave SSH closed, and when `ssh_openings` names nothing that is no rule of UFW.
   To take away the line of a rule that lets in opens nothing. So that part refuses it only while the rule for the tailnet is not loaded, with the command that loads that one, or while the home network would lose its loaded way in and `sudo ufw reload` can give it back. When the files must not be loaded, often because of this same rule, it can go, and the tailnet is the way in until the files are right.
   To add one in front, to insert one and `ufw reload` load the files, so nothing in them may open SSH (`findProblemOfLoading`), and for a reload no finding about another file of UFW may be open. UFW does not put a rule in front when there is one for the same with another action, so that is refused too (`findProblemOfReplacing`). `writeInsertCommand` names the address family, because `ufw` otherwise makes a rule for both.
   **A line in these files can be no rule of UFW**, and then only `ssh_openings` names it. `findFileOpening` refuses every change while such a line would open SSH, except the removal of the rule that made it. An entry with `widens` counts in any case: the machine itself has found that somebody gets in by it who cannot now. `fleet-firewall-rules` goes by `widens` alone, because `fleet-audit` has tried its commands there just before. `findStartProblem` refuses **Restart** in the same cases, because UFW loads its files when a machine starts. When the machine cannot judge a file, such as one with a script in it, no command is shown, and the text has the reason with the line (`readReason`). The commands for an edit add first, so Fleet also judges the files with both rules in them (`findProblemBeforeDeleting`). All three judgements are tested with `bootstrap/roles/firewall_rules/tests/loading.json`. Add a case there first when you find a spelling that opens SSH.
   Commands for the Fleet host are shown only for an audit of the last 10 minutes (`findOldAnswer`). The commands that load the files again or put rules in another order on another machine have no such limit: the page shows them by its last check, however old, and nothing judges them again. Press **Check now** first.
   On a machine whose public SSH is not closed, `needsLockdown` sends the owner to **Close public SSH** for port 22 and for `fleet-restore-ssh`, because no role alone puts these right.
   **At home a missing `fleet-restore-ssh` is no finding before SSH was closed once** (`judgeRestoreProgram`), because the setup leaves SSH open there on purpose. SSH that answers from the internet is found by `ssh_public_ports` and `exposure_home_ports` all the same.
3. `lookAtChange` runs the role with `--check --diff` (`isPreview` of `runPlaybook`). A role can say what it would do in words: a `debug` task whose message has `changes` and `notes`. Everything else is made from the events of Ansible, with the differences of files. What cannot be shown before it runs is a note.
   A preview that a refusal or an error ended without a change fails the job; one that got further shows what it found and says where it ended.
4. The answer is saved with a hash in the parameters of the job. `applyChange` looks again and stops when the hash is another one, so what is made is what was seen.
5. `changeWithUndo` arms the undo on the machine, runs the role, logs in anew over the tailnet, checks that the undo is still armed and that none ran meanwhile, and confirms. When any of it fails it waits and says how the machine is now.

| Change | Undo |
|---|---|
| `firewall_rules` | `fleet-rollback`, 5 minutes, under its own name |
| `remove_access` | `fleet-remove-access`, 5 minutes. See the role in `docs/bootstrap.md` |
| `sshd` | `fleet-rollback`, 15 minutes, because the role can install packages. Fleet stops the role after 14, so that it changes nothing with no undo armed |
| `firewall` | The role arms and confirms by itself |
| Other roles | None. They cannot close the way in. Fleet still logs in before and after |

A worker that dies in between confirms nothing. `explainCutOffChange` says so in the job, and a second run of it waits for the undo first (`waitForEarlierUndo`, `waitForEarlierAccessUndo`). So a job that did not succeed can be run again although a check no longer sees the finding, but not when Fleet cannot fix it or no longer checks the machine.

After a rule was removed `forgetRules` takes it out of the expected state, or its absence would be the next finding. What the check takes for the work of a job is in "After a job of Fleet" above.

**The tab Firewall** is made by `readFirewallPage` from the saved audit: `firewall_state` for the rules, and the listening ports with their program, whether UFW lets them in, and whether they answered from outside. UFW makes one rule for each address family; `groupRules` shows both as one. A change shows there only after the check that follows its job. That check is a task and no job, so `JobFollower` does not see its end: the tab reads again every 3 seconds while `isChecking`, as the tab Checks does. A Proxmox node shows its own firewall in the same layout, without buttons.

**To add a fix:** put the action of the check into `tagOfAction` for a role, or a function into `resolvers` (`src/server/fixes/resolveFinding.ts`). A tag must be safe to run alone, and one that can cut off the owner needs an undo in `guard` (`applyChange.ts`). If it changes what a check expects, say so in `listOwnChanges`.

## How to add

**The location lookup** has one card for several services (`components/locationLookup/`), and one entry in "Getting started" for all of them. Each part is a `LookupPart` with its own state, and the card shows the first state that is not "Working". Who is asked in which order is in `docs/integrations.md`.

**An outside service in Settings > Integrations.** Wrap its form in `integrations/IntegrationCard`. The state (Not set, Not tested, Working, Needs attention, Not working, Cannot be decrypted) and the time of the last test go in the card's title bar, never as a banner in the body. The body holds only what the owner reads or does, and a problem with what to do about it. When most installations need it, add it to "Getting started" too, as below.

**A value with the time it was read.** Wrap the value in `common/TimedValue`: a dotted underline, and the time in a tooltip. Never the time in brackets after the value.

**An address on a page.** Show every IP address with `common/CopyableAddress`, which adds the button to copy it. Never as plain text.

**A page.** Create `src/routes/<path>.tsx` with `createFileRoute`, load its data in `loader` as `src/routes/index.tsx`
does, and add it to the navigation in `AppShell.tsx` and to `src/shared/pageReferences.ts`, which has its name. Put what it shows in `src/components/<subject>/`. `pnpm dev` and
`pnpm build` write the route tree. Commit it. It is signed in by itself.

**A text that names a page.** Write it as the list in `src/shared/pageReferences.ts` has it, and it becomes a link where it is shown: `Settings > Integrations`, `the page Domains`, `the tab Storage`, `from Jobs`,
`the page of the machine`. This is for texts of the server and the worker, which stay plain text in the database, in logs and in messages. In a component, write a `<Link>`.

- **Show such a text with `common/LinkedText`,** never as `{problem}`. It takes nothing else in the text for a link or for markup, because a text can hold words of a machine.
- **A tab needs the machine.** The page around the text says which one it is with `<MachineOfTexts value={id}>`. The pages of a machine, of its setup and of a job do, and so does each entry of a list of several machines. Without it, the name of a tab stays text.
- **A text about another machine** must not name the tab in this way, or the link leads to the wrong machine. Write "on its page under Schedules".
- **A page of an outside service** that is written as `Settings > ...` goes into `phrases` with `reference: null`, and into `elsewhere` in the test. It must not have the name of a page of Fleet.
- **In a dialog over the page of a machine,** pass `onFollow` to close it, or it stays in front of the tab. `useChange({ onFollow })` and `useToast({ onFollow })` do that for the message of a problem.
- `tests/unit/pageReferences.test.ts` reads all of `src` and fails when `Settings > ...`, `page ...`, `tab ...`, or a known name after `from` or `under` is not on the list, or when the page has no route or the tab is gone. It cannot see other ways to name a page, or that a screen shows a text without `LinkedText`.
- **In a guide,** a page of Settings in bold, such as `**Settings > Integrations**`, is a link by itself. The names of other pages and of tabs stay bold text there.

**A server function.** Put the query in `src/server/<subject>/` and a `createServerFn` in `src/functions/<subject>.ts`.
Always call `.validator()` with a Zod schema, or `noInputSchema` when there is no input: a test fails without it. Use
`GET` to read and `POST` to change. Return only the columns the page needs, because all of it goes to the browser. A thrown
error goes to the log and the browser gets a general message, so return what the owner must read as a value.

**A field that the owner edits.** For a text on a machine:

1. Add the column to `machine` in `src/server/database/schema/machines.ts`, without `notNull()`, because null means
   unknown. Make the migration last in your branch, when the schema is final, and before you run the database tests, which need it: see "A table or
   column".
2. Add the field with the same name to `machineDetailFields`, which `machineDetailsSchema` is made of. `optionalText(<limit>)` trims, limits the length, turns
   empty text into null and keeps line breaks. Give the limit a name next to `longestLine`. This is the only place that
   checks it, for the form and the server.
3. Add its name and format to `descriptions`. Their order is the order in the question and in the event.
4. Add it to `readDetails`. `updateMachine`, `saveMachine`, the sign-in and the event need no change.
5. Add an input to `DetailInput.tsx`. `pnpm typecheck` fails without it. A value that the input holds in another way is
   converted there, as the price is.
6. Show it in `MachineOverview.tsx` with `editable(machine, '<field>', <value as shown>)`, also when it is empty.
   **Nothing fails without it,** but the owner then cannot reach the field. When only servers have it, add it to `serverFields` in
   `machineRules.ts`. `NewMachineForm` asks only for what a new machine needs, and `addMachineSchema` has one shape per kind. For the dashboard, add it to the `select` in
   `listMachines`, then to `MachineCards.tsx` for phones and to `columns` in `MachineTable.tsx` for computers. To search
   it without showing it, add it to `alsoSearched`.
7. Extend the tests, listed under "Tests of the machine screens" in `docs/testing.md`. `pnpm typecheck` finds steps 3
   to 5 and the sample in `tests/unit/sharedText.test.ts`.

For a text on something else, follow the label of an address:

1. The column, without `notNull()`, in the table that has it.
2. A schema with the ID and the text in `src/shared/`: `labelAddressSchema`. `optionalText` is private to `src/shared/machines.ts`. For another file there, move it to `formats.ts` rather than writing it again.
3. The function that saves it, in `src/server/<subject>/`, with its event in the same transaction: `labelAddress`. It answers with a `ChangeResult`, also when the row is gone.
4. A server function with that schema: `saveAddressLabel` in `src/functions/machines.ts`.
5. The text in what the page reads, and a `ModalForm` with `useChange`: `AddressItem` in `AddressList.tsx`. Give the form a `name` with the ID, because the page has one for each row, and send an empty field as null.

`EditableDetail` and `DetailInput` are only for machines. For a DNS record, read "DNS records" in `docs/data-model.md` first: it says which columns a reading or a job writes, and when a row goes.

**An item of Getting started.** Add one entry to `items` in `src/server/setup/gettingStarted.ts`: its key, title, purpose, the page with the ID of the card, and how its state is read. The panel on the dashboard shows it by itself.

- **The form is on its real page and nowhere else.** The panel only links to it. A card of `IntegrationCard` has the ID `<name>-card`.
- **Read the state from the database and local files only,** because the dashboard waits for it. Never ask an outside service there. For keys that were tested when they were saved, `describeKeys` is enough.
- **Call `bringItemBack` where its keys are saved.** Otherwise an item that was skipped once stays hidden when it stops working later.
- **Never change a key.** What the owner skipped is saved under it, in `setup_skipped_items`.
- **An installation that had nothing left to do sees the panel again** when an item is added. That is right for something new to set up, and wrong for what has a good default. Give the second kind `isOptional: true`, as the location lookup has: while it is not set up it is listed, but does not make the panel appear. When its last test or lookup failed, also for a moment, it does.

**A guide.** Add a file to `guides/` with the lines that `readGuide.ts` expects, and write its parts as `##` headings. Leave `tested` empty until
somebody has followed it: the page then says so. The mark means that a person or an agent followed the steps to the end on real or virtual
machines with the systems in `tested_versions`. What the test left out or did in another way goes into `tested_limits`, and the page shows it.
After a change of the steps, follow them again or empty the mark. For something that Fleet leaves out on purpose, `unavailable` says why.

- **A command** is a block whose first line says where to run it, such as ` ```sh On your computer `. The page shows it with a copy button.
- **A link to another guide** is `locked-out.md#a-proxmox-node`, and `#afterwards` in the same one.
- **To open it from a screen,** add the place to `guideLinks.ts` and put a `GuideLink` on the screen. It opens the guide over the page
  at that heading, so nothing that was typed is lost.
- **Bold text is a button or field of Fleet,** unless it ends in a colon or a period. `tests/unit/guides.test.ts` looks for it in the
  source of the screens. It also checks every link and heading, the options of `install.sh`, the `fleet` commands, the port of each `ssh -p`, and that the commands which a screen
  shows too are the same. When it fails after a change of a screen, change the guide. A label of another website belongs in `labelsElsewhere`.
- **A block with several commands is one command,** joined with `&&`, when a later one must not be missed. `sudo` can throw away what
  was typed or pasted while it ran, so the lines after it are never run, and nothing says so (seen with sudo 1.9.15p5 on Ubuntu 24.04, in
  a terminal without bracketed paste). The test refuses a line after one with `sudo`.
- **It cannot check the order of steps** or what a button does. For that, somebody has to follow the guide on a machine.

**Keys for an outside service.** Follow `porkbunAccess.ts` in `src/server/integrations/`: test the keys, then save them with
`writeSealedFile` in `integrationKeysDirectoryIn`. The browser gets only whether they are set. The addresses for notifications are the one exception. Read the file at each use, so that
new keys work in both processes at once.

**A notification address,** such as another service that takes messages.

1. In `src/shared/notifications.ts`: `notificationFormats`, its label, its schema in `notificationAddressSchemas` and its shape in `notificationTargetSchema`.
2. The request in `writeRequest` (`src/server/notifications/sendMessage.ts`), and its texts in `TargetCard.tsx`. Saving, testing and removing (`targets.ts`) need no change, and neither does the database.
3. A case in `tests/unit/sendNotifications.test.ts`, and a row under "Webhook, ntfy and Discord" in `docs/integrations.md`.

Every target is one `address`, sent with an HTTP request. One with several fields, or with another protocol such as SMTP, also changes the form in `TargetCard.tsx`, `saveOutcome` in `src/worker/sendNotifications.ts`, which finds the target again by its `address`, and how `sendMessage` sends.
What an older version does with it: "When the updater and the images have different versions".

**An address for programs, or a stream.** A route with `server.handlers`, as in `src/routes/healthz.ts`. Validate its
input with Zod by hand. The test for server functions does not see it.

**A table or column.** Change `src/server/database/schema/`, run `pnpm db:generate --name <what_changed>`, read the SQL,
and commit all of `drizzle/`. What belongs in `docs/data-model.md` is said there, under "What this file holds". See
"Migrations" there before two branches do this at once.

**A step of a job.** Give it in `src/worker/setUpMachine/index.ts`, and in `src/worker/setUpProxmoxNode/index.ts` for a node, a function that gets the
`JobContext`, and remove its reason from `skipRules` in `src/server/jobs/setupPlan.ts`. For a new step of a setup, add:

- its key to the list of its job type in `jobStepKeys`, and a title to `jobStepTitles`, in `src/shared/jobs.ts`,
- its function to `work` of that job type,
- its text for the review to `effects` in `readSetupPlan`, and a rule to `skipRules` when it can be skipped, in `setupPlan.ts`.

`pnpm typecheck` finds all of these except the rule. No migration is needed. Older jobs do not get the step: see "Job types and their steps". How to run a command: "Running a command on a machine". Then:

1. It must be safe to run twice, and change nothing the second time.
2. Give every secret to `protectSecret` before the first line of `log`.
3. Throw `StepFailure` with a sentence for the owner. Return `skipped(...)` when a service is not set up.
4. Pass `signal` to everything that waits. `runCommand` ends the program and its children with it.
5. Extend `tests/unit/setUpMachine.test.ts`, which has stand-ins for `ssh` and Ansible: see "The stand-ins for ssh and Ansible" in `docs/testing.md`.

**A job type.** Add it to `jobTypes`, `jobTitles` and `jobStepKeys` in `src/shared/jobs.ts`, its steps to
`src/worker/jobDefinitions.ts`, and a function that queues it to `changeJobs.ts`. `pnpm typecheck` finds what is missing. A
type that the worker does not know stays queued.

**A scheduled task.** It belongs to Fleet itself or runs once for each machine that Fleet checks. "Monitoring: the foundation" says how the parts work together.

1. In `src/shared/schedules.ts`, add its key to `everyFleetTaskKey` or `everyMachineTaskKey`, and its title, first schedule and shortest interval to
   `taskDefinitions`. A new key needs no migration.
   A task of machines runs on those of `listCheckedMachines`, or with `runsOn: 'sftp'` on SFTP storage.
   With `isBuilt: false` the key exists and nothing else: no row, no run, no page. Use it only when the work comes later with another change.
2. Write the work in a file of its own below `src/worker/`, as a `FleetTask` or `MachineTask` (`src/worker/tasks/task.ts`), and add it to `fleetTasks` or
   `machineTasks` in `src/worker/scheduledTasks.ts`. `pnpm typecheck` fails until both have the key. The worker adds the default row to `schedule` at its next start.
3. Throw an `Error` when it failed. It must be safe to run twice. Return `{ skipped: 'why' }` when it could not do its work and that is no failure. A
   task whose outside service is not set up returns without an error, as `fleet_release_check` does.
4. Extend `tests/unit/schedules.test.ts`. It counts the schedules and lists the due tasks, so a new one changes what
   it expects. It works from today's date, so a monthly task is due there on some days and not on others: look only for the
   names that the test is about. Test the work itself next to its own code.
5. Write its part in `guides/scheduled-tasks.md`, which the icon on its card opens: the title as the heading, at the same place as in the list of keys, what it reads or changes and through what, `**While it is off:**`, and `**At first:**` with the first schedule in the words of
   `describeTiming`. `tests/unit/guides.test.ts` fails without it, and when the title or the first schedule differs. It cannot check the rest, so change the text too when the task does something else.
6. Add it to `AGENTS.md`, to "Schedules" in `docs/data-model.md`, and to `docs/operations.md` if the owner sees it.

| Task | First schedule | Runs |
|---|---|---|
| `fleet_backup` | `30 2 * * *` | In the loop. At its end it asks the machine for a backup of Pulse and does not wait for it |
| `fleet_release_check` | Every 86,400 seconds | In the loop |
| `specs_refresh` | Every 86,400 seconds | In the loop |
| `proxmox_refresh` | Every 300 seconds | Beside the loop |
| `domains_read` | Every 900 seconds | Beside the loop. Does nothing without the keys of Porkbun |
| `location_database_refresh` | `0 4 2 * *` | Beside the loop. Does nothing while GeoLite2 is in use |
| `geolite_refresh` | Every 86,400 seconds, and at most 7 days apart because of the license | Beside the loop. While DB-IP is chosen it only deletes what is left of GeoLite2 |
| `pulse_read` | Every 30 seconds | Beside the loop. A poll. Does nothing until Pulse is connected |
| `dokploy_read` | Every minute | Beside the loop. A poll. Does nothing without the read-only key of Dokploy |
| `tailscale_read` | Every 300 seconds | Beside the loop. A poll. Does nothing without a client of Tailscale |
| `notifications_send` | Every 30 seconds | Beside the loop. A poll: see `integration_state` |
| `monitors_check` | Every 30 seconds | Beside the loop. A poll. Checks the monitors whose own interval is over |
| `heartbeat_send` | Every 60 seconds | Beside the loop. A poll. Does nothing without an address |
| `daily_summary` | `0 8 * * *` | Beside the loop. Only writes the message |
| `truenas_read` | Every 300 seconds | Beside the loop. A poll. Does nothing without a TrueNAS system whose key the owner entered in Fleet |
| `network_read` | Every 300 seconds | Beside the loop. A poll: see `integration_state` |
| `home_ports_check` | Every 86,400 seconds | Beside the loop |
| `full_check` | Every 21,600 seconds, for each machine | Beside the loop, on as many machines at once as the owner allows, at first 4 |
| `quick_check` | Every 3,600 seconds, for each machine | The same as `full_check`. Only the sections `ssh` and `firewall` (`proxmox` of a node, and `recovery` as in "Checks"), and the look from outside |
| `automatic_updates` | Every 86,400 seconds, for each machine | Never in the worker: the machine keeps it. See "The updates of a machine" |
| `benchmark` | The 1st of each month between 02:00 and 05:00, for each machine | As `full_check`, without the Fleet host. Only queues a job. See "Benchmarks" |
| `steal_read` | Every 86,400 seconds, for each machine | The same machines. Reads two lines of `/proc/stat` |
| `restart_window` | `0 3 * * 0` between 03:00 and 05:00, for each machine, off at first | As `full_check`. Only queues a job. See "The restart window" |
| `kernel_check` | Every 3,600 seconds, for each machine | As `full_check`. Section `kernel` |
| `hardware_check` | Every 86,400 seconds, for each machine | As `full_check`. Section `health` |
| `disk_test_short` | Every 604,800 seconds, for each machine | As `full_check`. Only starts the tests |
| `disk_test_long` | `0 1 15 * *` between 01:00 and 05:00, for each machine | The same |

So those with an interval have no fixed time of day: it depends on when Fleet was installed and when they last ran, and for a task of a machine on its place on the grid.

**To run one now,** call `requestTask` (`src/server/schedules/schedules.ts`), as **Run now** in Settings > Schedules does.

- In a test, call the function that does the work, as `lockdown.test.ts` does with `lookAtLockedMachines(database, signal)`, `setUpMachine.test.ts` with `readProxmoxNodes(database, settings, signal)`, `domains.test.ts` with `readDomains(database, settings, signal)` and `readMachine.test.ts` with `readMachine({ database, settings, signal, machineId })`.
- In a database for development, `.data/fleet.sqlite`, make it due: `update schedule_run set started_at = 0 where task_key = 'specs_refresh'`. When it has never run: `update schedule set created_at = 0 where task_key = 'specs_refresh'`.
  The worker starts it within about a second.
- `specs_refresh` looks up reverse names and asks the locked machines from outside only with `NODE_ENV=production` (`mayLookUpNames`), so never in `pnpm dev`.

How it runs:

- **Time.** `cronExpression` has five fields: minute, hour, day of the month, month, day of the week. `30 2 * * *` is 02:30
  every night. It is in UTC: see "The timezone".
  An interval counts from the start of the last run. For a task of a machine see "When a machine has its turn".
- **First run.** A new row counts from the moment it was added, so nothing runs at once.
- **Missed runs.** A task that was missed, once or many times, runs once when the worker is back. One with a window waits for the next window.
- **Off.** `schedule.enabled` set to false switches it off. The worker reads the row again every second, so any change
  works at once, without a restart. **A deleted row comes back** at the next start of the worker, switched
  on and with its first schedule. After the row exists, a change to `first` in `taskDefinitions` does not reach it: that needs a migration.
- **Failure.** `schedule_run.result` becomes `failed`. The reason is only in the log of `worker`, as `A scheduled task
  failed`. It is not tried again before its next time, and no event is written. `domains_read` also saves it in the setting `dns_reading`, and the page Domains shows it.
- **Last run.** `findLastRun` in `schedules.ts`. The page Schedules shows that of each task, and Settings > Diagnostics that of each task that ran in the chosen period.
- **The last run of a task is never removed,** however old. A task without a run counts from the day its row was added, so a
  rare one would run again at once.

**Keep a task to a few seconds.** Tasks run in the loop of `src/worker/main.ts`, one after the other, except those beside it. Jobs run beside it too. While
a task runs in the loop, no job starts, no other task starts, and the result of an update is not noticed. An
update cuts it off: see "Updating Fleet".

**All other tasks run beside the loop.** Only the three in `tasksInLoop` in `scheduledTasks.ts` hold it up. A task beside the loop never runs twice at once, however long it takes. Give the `signal`, the third argument of every task, to
everything that waits: the worker waits for the task when it stops.

**Such a task can meet a machine on which a job runs.** For a task of a machine the scheduler keeps them apart: see "Monitoring: the foundation". For a task of Fleet itself nothing does.
Work on DNS is the exception: `domains_read` and the steps of jobs that read or change records go through `oneAtATime`.

- One that only reads need not avoid it. `readProxmoxNodes` does not look for a job. It skips a node that is not `active`, so also one in its first setup, but it reads an active node whose setup runs again.
- Before it saves something that a job writes too, it must look whether that has changed since. `lookAtLockedMachines` compares the time of the saved row and then leaves that row alone. It still saves when a port answered (`public_ssh_answers`).
- One that changes a machine must be a job instead, because two changes would share the undo of the machine.
- A task has no `JobContext`. For `fleet-audit` use `auditAlone` (`src/worker/readMachine/auditAlone.ts`). Another command needs a temporary folder, `writeKnownSshFiles` and `runSsh`, as in that file.

**The look at the location databases** is no scheduled task and leaves no `schedule_run`, because the owner could turn a task off and the license of GeoLite2 still counts. `work` in `src/worker/main.ts` starts `keepLocationDatabases` (`src/worker/locationDatabase.ts`)
without waiting for it. At the start and then every hour it deletes GeoLite2 when that is too old or damaged, downloads DB-IP when that has to answer and is missing, and looks up again what was read from GeoLite2.
The monthly task `location_database_refresh` is one. Both call `refreshDbIp`, and that `downloadOnce`, which joins a download that runs already. It may take
10 minutes and ends when its `signal` says that the worker stops. A task in the loop that waited for it would keep
new jobs from starting for as long.
Always use `refreshDbIp`: two downloads at once would both write `dbip-city-lite.mmdb.new`.

Only the task `geolite_refresh` downloads GeoLite2, so it needs no such guard. The web process only saves the choice and asks for the task. Both processes delete the files: `web` when the owner goes back to DB-IP, and the worker after a download that ended later than that, so it looks at the choice again at its end.

**A command of the `fleet` host program.** The program is one Python file without packages,
`bootstrap/roles/fleet_app/files/fleet`.

1. Write a function, and add the command to the parser in `main`. With `help` it is listed for the owner. Call it inside the
   `with open(LOCK_FILE...)` block. Only a command that changes nothing and must answer during an update goes before it, as
   `status` does.
2. Raise `FleetError` with a sentence for the owner. It becomes `Error: ...` on stderr and exit code 1. Wrong arguments, and
   a start without root, give 2.
3. **Never open the database or a file of the app as root.** The app owns that folder and could put a link there. Add a
   command to `src/web/database.ts` and call it with `run_database_command`. See "The database command". An older image does
   not have it: see "When the updater and the images have different versions". An unknown command and a failed one both give
   exit code 1. So let a new one print its answer and end with 0, also when the answer is bad, as `check-idle` does.
4. Test with `python3 -m unittest discover bootstrap/roles/fleet_app/tests`, and a command of `database.ts` in
   `tests/integration/database.test.ts` with `pnpm test`. Containers are only tried on a real machine: see
   `docs/testing.md`.
5. Add it to the table in `docs/operations.md`.
6. **The button does not bring it to a machine.** Only `install.sh` replaces the program, so the notes of the release need
   `Machine setup: changed`.

**Something the app asks of the machine.** The app can ask for two things only: a version of Fleet, through the file
`request/version`, and a backup of Pulse, with the word `scheduled` or `manual` in `request/pulse-backup`. The programs on the machine ignore and remove anything else. This is a safety rule, explained under "The update
button" and "The backups of Pulse" in `docs/security.md`. **Everything else that a button does must run inside the app,** in `web` or as a job in
`worker`. The app sees `/data`, the status files and what `fleet-audit` found. It has no root, no Docker and no `fleet`
command. What needs those is a command for the owner, and the page shows the text to type, as the Backups page does for
`fleet restore`.

**Back up now** is the example. `web` makes the copy itself: `backUpNow` in `src/functions/backups.ts` calls `backUpDatabase`
in `src/server/database/migrate.ts`. No worker, job or updater takes part. After that it calls `requestPulseBackup`, and the machine makes the one of Pulse. `sudo fleet backup` reaches the same function through
`src/web/database.ts`. To offer something both ways:

1. Put the work in one function in `src/server/<subject>/`.
2. Call it from a server function in `src/functions/<subject>.ts` that answers with a `ChangeResult`, and from
   `src/web/database.ts` for the `fleet` command.
3. Add the button to the component of the page, with `useChange`.
4. Test the function in `tests/unit`, the command in `tests/integration/database.test.ts` and the button in
   `tests/end-to-end/update.spec.ts`, which has the test of the Backups page.

SQLite's `integrity_check` holds up every other request of `web` while it runs, so keep such work short there. During an
update `web` is stopped and cuts off what a button started.

**A setting that the owner changes.** Write its schema with its bounds in `src/shared/`, and a file like `src/server/workLimits.ts`, which reads it with `readSavedSetting`, gives the first
value when there is none, and saves it with `writeSavedSetting` and an event. No migration is needed. Read it when it is used and never once at the start, so that a change needs no restart. Add its key to the list in
`docs/data-model.md`.

Its form is a `common/SettingCard` on a page of Settings, as in `HealthLimitsForm`. Give it the saved value, the fields, the two conversions between the value and what the fields hold, and the
schema of the server. It makes the card, the form and the button. Every card has a title, and what the owner reads first is inside it, above the fields:

- **Nothing is saved by changing a control.** The form has one primary button **Save** below its fields, which is disabled until something differs from what is saved.
  A button that starts something, such as **Back up now** or **Reset to default** of a schedule, works at once. **Fill in the defaults** on a `SettingCard` only fills in the fields, and **Save** is still needed. Filters that only change what is shown are no settings.
- **Use `formChangeSchema` with `saveFormChange` in the server function.** The form sends the value that it was filled from, and is refused when another page has saved something since. It follows what is
  saved elsewhere while nothing is typed (`common/useSettingForm`). The message is "Saved", with what follows from it if that is not clear.
- **Another shape stays outside of it,** instead of a property of `SettingCard` for one page: the reserved names, which send their text, and a schedule, whose form is a window.
- **The width of the cards on these pages is `max-w-settings`,** set once in `styles.css`. Only the list of Diagnostics is wider.
- **A short list in such a form** is one field with a control of its own, as `BenchmarkPlaces`: a list with **Edit** and **Remove**, and a window that changes the form and saves nothing.
- **The addresses for notifications** use `useSettingForm` without the card, because theirs also has a state, a test and **Remove**.
- **A form for a key or an address that is never shown,** such as that of the heartbeat, has nothing to compare. Its button is **Test and save** or **Test and replace**, for Pulse without the test **Save** or **Replace**, and `useIsEntered` keeps it disabled while all fields are empty.
- Add the form to `tests/end-to-end/settings.spec.ts`, which goes through all pages of Settings.

**A setting from the environment.** Add it to `src/server/settings.ts`, `.env.example` and, for the machine,
`bootstrap/roles/fleet_app/files/compose.yaml`. Give it a default there: see "Making a release" in `docs/operations.md`. Its name is then also searched
for in the browser files.

## Things that surprise

- **Middleware refuses by throwing a response.** The browser treats a returned one as the result of the function.
- **`src/start.ts` replaces the defaults of TanStack Start**, including its check for requests from other sites. That is
  why `crossSiteMiddleware` is listed there.
- **Tailwind and Ant Design share one set of colors.** `src/theme/theme.ts` sets the tokens, Ant Design turns them into
  CSS variables, and `styles.css` hands those to Tailwind. Set a color in one place only: the theme. Text needs a contrast of 4.5 with
  what is behind it, in light and dark. `readableColors` and the rules for tags in `styles.css` are there because the colors of antd have less. `expectReadableText` in the browser tests measures it, also for placeholders, and `readable.spec.ts` does so for the pages with sample data.
- **Styles are in layers**, and Tailwind's utilities come last, so `className` wins over Ant Design without `!important`.
  The order is in the first line of `styles.css`. Pro Components have a layer of their own, `antd-pro`. A layer that is
  missing there comes last and wins over everything.
- **The server cannot know the width of the screen.** A list that is a table on a computer and cards on a phone renders
  both, and CSS hides one. ProLayout decides in the browser instead, so `styles.css` hides its menu on phones until then.
  See "The first picture is the last one".
- **The server waits for the whole page** (`src/server/renderPage.tsx`). Fields of Pro Components load their code on first
  use, and `renderToString` would leave them out.
- **Give every form a `name`.** Without one Pro Components makes a random id, and the browser complains that the page
  differs from what the server sent.
- **Never read `localStorage` while rendering**, for the same reason. ProTable does when it stores the columns itself, so
  `useColumnChoice.ts` does it after the first picture.
- **Queries run with `networkMode: 'always'`** (`src/router.tsx`). With the default, TanStack Query waits without an error for
  as long as the browser says that it is offline, and a page that follows a job then stands still.
- **The address of the page changes too late to be the value of a text field.** `useSearchText.ts` keeps the text itself.
- **`BlockList` of Node takes `::ffff:0:0/96` as every IPv4 address.** See `addressScope.ts`.
- **Light or dark comes from a cookie.** On the first visit the server guesses light. A script saves the right one and
  loads the page once more before anything is painted.
- **Pro Components speak Chinese** without the locale set in `ThemeProvider.tsx`.
- **A button of antd can keep an invisible loading icon** when the loading was very short, about two pictures of the browser, or the button
  was hidden meanwhile. antd waits for the end of an animation that the browser cancelled, and a screen reader then still says "loading". `ThemeProvider.tsx` gives all buttons an icon
  of our own, which antd shows and removes without an animation. Do not take it away.
- **Only `better-sqlite3` is installed in the images.** Everything else is bundled, so other packages belong in
  `devDependencies`. A package with native code must be added to `dependencies`, to `installedPackages` in
  `vite.config.ts` and to `external` in `scripts/build-processes.mjs`.
