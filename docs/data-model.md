# Fleet: Data model

| | |
|---|---|
| Version | 0.79.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2027-01-02 10:06 CST |

The tables are in `src/server/database/schema/`. The lists of allowed values are in `src/shared/values.ts`, and the shapes
of JSON columns in `src/shared/documents.ts`. `role` and `location` start
filled: see "First data". No code fills these yet:
`guide_progress`, `provider_key`, `certificate` and `certificate_target`.

## What this file holds

A new table gets a row under "Tables". **A new column is not listed,** because the schema is the list. Write about it
here only when the schema does not show something:

- a unit, or what null or a value means, when the name does not say it, or a name that differs from the spec: under
  "Conventions"
- a trigger: under "Rules the database enforces across rows"
- something that code must check or keep in step: under "Rules that code must keep"

## Conventions

- Every table has `id` (UUID), `created_at` and `updated_at`. Drizzle fills them, so plain SQL has to do it itself.
- A moment is milliseconds since 1970 in UTC. A day without a time is `YYYY-MM-DD`.
- A column is `camelCase` in the schema and `snake_case` in SQL. Drizzle converts the name.
- Null means unknown. For yes-or-no values too: `disk_health.smart_ok` null is not a failure.
- Money is in cents (`machine.price_cents`). The spec calls it `price_amount`.
- **The length of a text is limited only in the Zod schema** (`src/shared/`), not in the database. Checks in the
  database are for allowed values, ranges, formats, and columns that depend on each other. A nullable column is one
  `ALTER TABLE`, but a new check makes Drizzle build the whole table again.
- No column holds a secret, and neither do `job.parameters`, `setting.value` or any `payload`.

## Tables

### Lists (`catalog.ts`)

| Table | Holds | Relations |
|---|---|---|
| `provider` | Companies that rent out machines | |
| `role` | What a machine is for, with a three-letter code and the hints for choosing | |
| `location` | Cities with a three-character code | |
| `reserved_label` | Names and identifiers in use elsewhere, never given to a new machine | |
| `fleet_key` | Fleet's public SSH keys | |
| `provider_key` | Which key was uploaded to which provider | `provider`, `fleet_key` |
| `setting` | The owner's choices in Settings, and what Fleet remembers about itself, by key. See below | |

Keys in `setting` that Fleet writes, with their shapes in `src/shared`:

| Key | Holds |
|---|---|
| `fleet_releases` | Known releases, when they were asked for, and why that failed |
| `fleet_update` | The last version that was asked for. While `isRunning` is true, no job and no scheduled task starts. For the exception see "Updating Fleet" in `docs/architecture.md` |
| `setup_skipped_items` | The keys of the items of "Getting started" that the owner skipped. Saving the keys of an item takes it out. `reserved_names` is put there when the list becomes empty |
| `porkbun_check` | What the last test of the keys of Porkbun found. The keys are in a file: see `docs/security.md` |
| `notification_target_webhook`, `_ntfy`, `_discord` | How the last message to each address went, and until when Fleet waits before the next. Never the address |
| `iplocate_check`, `maxmind_check` | How the last test of the key went. For iplocate.io also the last lookup, and for MaxMind a download that it refused because of the keys. Never the key |
| `geolite_download`, `db_ip_download` | Why the last download of that database failed. No row when it went well |
| `fallback_database` | `geolite2` or `db-ip`. Without the row it is `db-ip` |
| `tailscale_check` | What the last test of the client of Tailscale found, with an HMAC of its ID and secret. A result for another client is ignored |
| `homes_without_gateway` | By the ID of the location: the open ports of a home, their findings and what was accepted, from when its gateway left until the next one takes over, at most 24 hours. Never the address. The shape is in `src/server/home/homesWithoutGateway.ts` |
| `heartbeat_check` | How the last signal went. Never the address |
| `dokploy_check` | What the last test of the two keys of Dokploy found. Never the keys |
| `dokploy_servers` | By the ID of the machine: its server in Dokploy, the address that it has there, and the type and fingerprint of the key that Dokploy logs in with |
| `uptime_announcements` | Which outages the owner has a message about, until the message that they are over |
| `uptime_exclusions` | By monitor: the places that do not check it, and why |
| `uptime_rolled_until` | Until when the results of monitors are added up by hour |
| `work_limits` | On how many machines tasks work at once, and how many jobs run at once. Without it, or when it is damaged, 4 and 3 |
| `timezone` | The timezone of Fleet that the owner chose. Without it, or when it cannot be read, `FLEET_TIMEZONE`. It only says how times are shown: see "The timezone" in `docs/architecture.md` |
| `schedules_in_utc` | That the schedules and billing periods of an older Fleet, which were in the timezone, are converted to UTC |
| `benchmark_settings` | The traffic limit and the locations of the network test. Without it, those in `src/shared/benchmarks.ts` |
| `certificate_settings` | Whether new certificates come from Let's Encrypt or from its staging service. Without it, or when it cannot be read, Let's Encrypt |
| `notification_panel_started` | When the panel Notifications came to this database. What was over by then was marked as read |
| `benchmark_choices` | By the ID of the machine: whether the owner turned the network test, or the schedule of a Proxmox node, on or off. Without an entry the rules decide |

### Machines (`machines.ts`)

| Table | Holds | Relations |
|---|---|---|
| `machine` | One row per machine | main `role`, `location`, `provider` |
| `identifier_history` | Identifiers that must never be used again | `machine`, null once deleted |
| `tag`, `machine_tag` | Tags | `machine` |
| `machine_role` | Additional roles, never the main one | `machine`, `role` |
| `machine_address` | IP addresses | `machine` |
| `address_lookup` | One row for each address that was looked up, with its `source`: everything that iplocate.io said (`iplocate`), or only the network from GeoLite2 (`geolite2`) for an address without an answer of iplocate.io. `null` is unknown, and `is_hosting` without `hosting_provider` is a datacenter of an unknown provider | None, because an address is looked up before its machine is there. Joined by `address` |
| `ssh_access` | How Fleet logs in. The way through a home gateway is not here, because it is looked up each time | `machine` |
| `sftp_endpoint` | Storage reached over SFTP, at most one per machine | `machine` |
| `guest` | A virtual machine or container of a Proxmox node. See "Proxmox nodes and their guests" | the node, a `machine` |
| `integration_link` | A machine's ID in another system, at most one per system. `match_method` is `manual` when the owner chose it | `machine` |
| `snapshot` | Latest answer of an integration, overwritten. `log_counts`, `log_errors` (for one hour), `log_server` and `log_absence` are in "Errors in the logs" of `docs/architecture.md`. `log_server` also has the last time of trouble and what the store does with new lines. `containers` has the containers that Pulse sees on a machine, with `fetched_at` as the time when the machine reported them. `pulse` of a TrueNAS system also has what Pulse says about its pools and disks (`trueNas`). `truenas` is only for one with a key in Fleet: the last good answer and the problem since then, if any (`trueNasSnapshotSchema`); `fetched_at` is the time of the good answer. `fleet_audit` is the whole last answer of `fleet-audit` (`saveAudit`, `readSavedAudit` in `src/server/detection/savedAudit.ts`), about 30 kB. `lockdown` is what Fleet knows about its public SSH, called "the saved row" under "Closing public SSH" in `docs/architecture.md`, and `public_ssh_answers` when its ports of SSH last answered Fleet from outside. `public_ssh_history` says whether public SSH was ever closed (`history`: `closed_before`, `never_closed` or `not_seen`), and never leaves `closed_before`. It has the last state of each sign of that, `open` or `closed` (`signs`), when the last lockdown was confirmed (`lockdownMark`), whether its finding speaks for the check of what listens too (`saysListening`), and for each address when a check from outside last got no answer on both ports of SSH while the machine itself answered (`silentAt`). `pulse` and `tailscale` are what these services said last, and go when the link changes. `hardware` is what the tasks `kernel_check` and `hardware_check` read last, the counters with their changes of 7 days, restarts that Fleet did not start, when ZFS and Btrfs were last verified, and every array, pool and disk with SMART that was seen (`src/server/hardware/hardwareSnapshot.ts`). `network` is what a network device or a home machine without Tailscale answered, and `home_ports` the open ports of a home, on the row of its gateway and never with the address (both in `src/shared/home.ts`). `sftp` is what the last looks at SFTP storage found (`sftpSnapshotSchema` in `src/shared/sftp.ts`), and goes with its login. `cpu_time` has the last two daily readings of the CPU counters, for the steal | `machine` |
| `discovered_item` | Everything an outside service listed last, with its `payload` (`ExternalItem`). `linked` belongs to a machine, `new` waits for the owner on the page Discovered, `ignored` is hidden and stays when the service no longer lists it | |
| `traffic_period`, `traffic_counter` | Traffic per billing period, and the last counter read. `complete` is false when a part was not seen. See "Pulse and traffic" in `docs/architecture.md` | `machine` |
| `guide_progress` | Steps of a guide that are done or overridden | `machine` |

### Checks (`checks.ts`)

| Table | Holds | Relations |
|---|---|---|
| `expected_state`, `check_result` | What should be, and the latest that is, per check. `src/server/checks/` fills them. See "Checks and notifications" | `machine` |
| `system_details` | Versions of each section of what a machine reports. See "System details" | `machine` |
| `firewall_state`, `update_state` | Latest state, one row per machine | `machine` |
| `benchmark_run` | Every run, with the machine as it was then (`machine_then`). A row without a `status` is one that runs, and there is never more than one. `results` is `benchmarkResultsSchema` in `src/shared/benchmarks.ts`: each test with its settings, and for the network the servers and ports | `machine`, null once deleted |
| `disk_health` | One row per disk and day. The last look of a day counts (`saveHardware`). A disk that is asleep or does not answer gets none | `machine` |

### Services, monitoring and domains (`services.ts`, `monitoring.ts`, `domains.ts`)

| Table | Holds | Relations |
|---|---|---|
| `service` | Cache of what runs on a machine | `machine`. The services of Dokploy (`dokploy`, by their ID there) and the apps of TrueNAS (`truenas`, by name). Containers that nothing manages have no row. `running_state` is filled for TrueNAS only; `container_count`, `cpu_percent` and `ram_mb` are empty, because the live state is worked out when a page is read (`listServices.ts`). `placed_at` is when Dokploy was last asked where it runs. `dokploy_server_id` null means Dokploy's own server only when `placed_at` is set |
| `log_ignore_rule` | Messages that the owner hid: the exact text of a group, for a service or all when null | `machine`, or all when null |
| `monitor`, `monitor_location` | What is checked, and from which machines | `machine`, `service` |
| `monitor_state` | How each monitor is now, one row for each address family. Lists and the dashboard read this and not the results | `monitor` |
| `monitor_result`, `monitor_result_hour` | Single results, and their sum per hour. Each is of one address family | `monitor`, `machine` |
| `incident` | Times in which a monitor was `down`, at most one open per monitor and address family. `partial` makes none | `monitor` |
| `domain`, `dns_record`, `dns_change` | Domains, records, and their history for undo. `dns_record.https` (`fleet` or `elsewhere`, without a check in the database) is for Phase 4b and empty today | `machine`, `machine_address`, `service` |
| `certificate`, `certificate_target` | Certificates, and where they are delivered | `machine` |

### Work (`work.ts`)

| Table | Holds | Relations |
|---|---|---|
| `job`, `job_step` | Work for the worker, and its progress | `machine`, or null |
| `event` | What happened, only ever added to. `message` is text for the owner, with old and new values cut short | `machine`, null once deleted |
| `schedule`, `schedule_run` | When tasks run, and the last runs. See "Schedules" | `machine`. Null for a task of Fleet itself, and in `schedule` also for the default of all machines |
| `poll_hour` | How long the polls of an hour took, one row for each poll and hour. See "Schedules" | |
| `task_request` | A task that must run soon, whatever its schedule says. At most one for each task and machine, and gone when the run starts | `machine`, or null |
| `integration_state` | How the last poll of an outside service went, one row for each. Overwritten each time | |
| `notification` | The outbox: what waits to be sent to the owner, and what was sent. See "Notifications" in `docs/architecture.md` | `machine`, null once deleted |

## Rules the database enforces across rows

These are triggers in `src/server/database/triggers.ts`. `web` installs them again at every start. They are **not in the
migrations**, because Drizzle rebuilds a table to change it and SQLite then drops its triggers silently.

- A new identifier matches the role, number and location. After a change of role or location the old one may stay,
  because the owner is only offered a new one.
- An identifier in `identifier_history` cannot be used again or removed. Changing one, or deleting its machine, adds it
  there. While a machine is `awaiting_ip` both give the identifier back, so a machine with one cannot return to that state.
- The Fleet host cannot be deleted. A constraint also keeps it from being retired.
- A location's code cannot change, and `in_use` cannot be turned off, while a machine uses it.
- An event cannot be changed or deleted.

## Allowed values

**A new value for one of the columns in this table needs a migration,** because a check in the database refuses it. The lists are in `src/shared/values.ts`, and `allowedValues` in the schema makes the checks from them. After a change of a list
run `pnpm db:generate`.

| Table | Columns with a list |
|---|---|
| `machine` | `kind`, `hosting`, `lifecycle`, `manage_level`, `virtualization`, `specs_source`, `traffic_counting` |
| `machine_address` | `family`, `scope`, `source`, `status` |
| `ssh_access` | `method`, `status` |
| `sftp_endpoint` | `auth_method`, `capacity_source`. Not `status` and `key_type`: see below |
| `integration_link`, `guest`, `discovered_item`, `guide_progress` | `match_method`; `kind`; `status`; `status` |
| `fleet_key` | `type` |
| `expected_state`, `check_result` | `set_by`; `status`, `severity` |
| `system_details`, `firewall_state` | `section`; `type` |
| `benchmark_run` | `trigger`, `status` |
| `service` | `source`, `type` |
| `monitor`, `monitor_state` | `type`, `address_family`, `expect`, `reach`; `state`, `address_family` |
| `dns_record`, `dns_change` | `owner`, `address_mode`, `reach`; `result` |
| `certificate`, `certificate_target` | `status`; `method` |
| `job`, `job_step`, `schedule_run`, `poll_hour` | `status`; `status`; `result`; `last_state` |
| `notification` | `kind`, `severity` |

These have no list in the database, so a new value needs no migration:

- `job.type` and `job_step.key`. The code has them in `src/shared/jobs.ts`.
- `snapshot.integration`, `integration_link.integration`, `discovered_item.integration`
- `event.type`, `event.actor`, `setting.key`
- `schedule.task_key`, `schedule_run.task_key`, `poll_hour.task_key`, `task_request.task_key`. The code has them in `src/shared/schedules.ts`
- `integration_state.integration`
- `expected_state.check_key`, `check_result.check_key`. The code has them in `src/shared/checks.ts`
- `check_result.last_known_status`, `last_known_severity`. TypeScript has the lists, but the database does not check them: see "Migrations"
- `sftp_endpoint.status`, `sftp_endpoint.key_type`, and `address_family` of `monitor_result`, `monitor_result_hour` and `incident`. TypeScript has the lists, but the database does not check them, for the same reason
- `guest.state`, `dns_record.type`, `dns_record.purpose`, `domain.provider`
- `machine_address.evidence`. TypeScript has a list (`addressEvidences`), but the database does not check it.

**Checks of another kind:**

| Table | Rule |
|---|---|
| `machine` | The form of `name` and `identifier`. `sequence` from 1 to 99. `identifier` and `sequence` only together, and with a main role and a location. Except when `unassigned`: a name, a location and a main role, which a network device does not need |
| `machine` | The Fleet host is never `retired`. A home gateway is at `home`. Unmetered traffic has no allowance. `traffic_reset_day` from 1 to 31, `price_cents` not negative, `term_months` above 0 |
| `machine_address` | `prefix` up to 32 or 128, by family |
| `ssh_access`, `sftp_endpoint`, `monitor` | `port` from 1 to 65535 |
| `role`, `location`, `reserved_label` | The form of the code or the identifier |
| `traffic_period` | It ends after it starts, and no traffic is negative |
| `guide_progress` | `overridden` needs `override_reason` |
| `monitor` | `tcp` needs a port, `closed` is only for `tcp`, `interval_seconds` at least 30, `timeout_seconds` and `failures_before_alert` above 0 |
| `dns_record` | `address_mode` exactly when it has a machine, and `machine_address_id` exactly when that is `specific` |
| `schedule` | Exactly one of `cron_expression` and `interval_seconds`, which is above 0. `window_start` and `window_end` only together, from 0 to 1439 |

Unique indexes are in the schema. The one to know: at most one row of `job` with the status `running` for each machine.

`openDatabase` turns on `recursive_triggers`. Without it, `insert or replace` gets around these rules. Always open the
database through it.

## First data

`web` calls `seedDatabase` after the migrations. The first time it adds 7 roles and about 116,000 locations in one
transaction, and saves `first_data_added_at` in `setting`. With that row present it does nothing, so what the owner
renamed or removed stays that way. **A later change to the files in `data/` therefore never reaches an existing
database.** That needs a migration.

- The full list makes the database 23 MB, and each backup too.
- `data/words.txt` and `data/locations.tsv` come from `pnpm seed:fetch`, which only runs during development. Never edit
  them by hand. `data/reserved-words.txt` is written by hand.
- The source of the word list ends with seven words of three letters that are not part of the 1,626. The script drops
  them, and the hash in the spec only fits without them.
- The Internet Archive answered the script with 429 on 2026-12-29. `words.txt` was made from a copy downloaded earlier
  that day, with the same cleaning and the same check of the hash.

## Kind is hardware, role is software

Read this before adding a kind or a role. `machine.kind` says what the owner rents or owns, and the main role says what runs on
it. A Proxmox node is a dedicated server (or a VPS) with the main role `pve`, and a TrueNAS system has the main role `nas`. The spec
lists both as kinds, which made the owner answer the same question twice (`DECISIONS.md` 142).

- **Ask `isProxmoxNode`, `isTrueNas` or `isHostRole` in `src/shared/machines.ts`, with the code of the main role.** Nothing else may
  decide it. The codes `pve` and `nas` must therefore not be changed.
- Both are the whole system of a machine, so `updateMachine` refuses them as additional roles. A machine that had one before this rule
  keeps it until its additional roles are changed.
- To make a machine a Proxmox node, or to stop it being one, its main role is changed. Its identifier follows unless the owner
  keeps the old one, so a node can still be called `app01.nyc`.
- "What is it?" offers `kindsToAdd`: VPS, dedicated server, SFTP storage and network device. `other` is valid and shown, and not offered.
  What each kind has is under "What each kind has, and where".
- **What runs inside a Proxmox node is no machine.** It has no name from Fleet, no identifier, no provider and no costs, and nobody enters it. It
  is a row of `guest`. There is no kind for it, and no machine has a parent. The spec has both (`DECISIONS.md` 143 and 158).
- The migration `0002_kind_is_hardware` turned the old kinds into `dedicated` and added the role `nas`. A machine with one of these kinds
  and another main role kept that role and its identifier, so for Fleet it is an ordinary server that can be set up. An event on its
  page says what it was and which main role to choose.
- The migration `0004_guests` removed the machines that Fleet had made for guests. One that somebody had changed, or that had a name, a job, a
  login or a DNS record, is kept with the kind `other`, and an event on its page says what it was.

## What each kind has, and where

`src/shared/machineRules.ts` is the only place that decides this. The add screen, the page of a machine, the dashboard and the
server ask it. `hosting` is chosen when a machine is added. A wrong one can be corrected before Fleet has done anything with the machine.

| | Rented server | Server at home | SFTP storage | Network device |
|---|---|---|---|---|
| Kinds | `vps`, `dedicated` | `dedicated` | `sftp` | `network_device` |
| Address when added | Public, or none for an order | Any, or none | Never asked | Any, required |
| Main role | Asked | Asked | `sto`, not asked | None |
| Identifier | Yes | Yes | Yes | None |
| `lifecycle` when added | `draft`, or `awaiting_ip` for an order | `draft` | `active` | `active` |
| Fields it does not have (`hasField`) | `isHomeGateway` | | Those of a server, `alwaysOn`, `isHomeGateway` | Those of a server, `isHomeGateway` |

- **What Fleet never sets up is `active` from the start,** because nothing is left to do: SFTP storage, network devices and
  TrueNAS. `findSetupExclusion` has the reasons, which the setup and the page show. When a new kind or main role makes a machine one of
  these, or no longer one, `updateMachine` and `assignMachine` change `lifecycle` with it.
- **Only a network device may be without a main role.** The constraint `machine_assigned_complete` allows it. Without a role it has no
  identifier, and it cannot become a server. A server that is changed into a device keeps its role and identifier.
- The code `sto` of the storage role must not be changed. Adding SFTP storage looks for it.
- `updateMachine` refuses a change to a field that the kind does not have. A value from before a change of kind stays in the table, hidden.
  Only `always_on` and `accepts_new_services` go back to their defaults, because they would still count.
- SFTP storage from before this rule can have another main role. It can only be changed to `sto`.
- **A wrong `hosting` is corrected by `changeHosting`** (`src/server/machines/changeHosting.ts`) while there is no job of any type, no `dns_record`, no address or
  name on the tailnet, and it is a draft or never needs a setup. Not for the Fleet host or an order.
  `findHostingChangeProblem` has the reasons, which the page shows with what to do instead. In one transaction with it:
  - `kind` stays a server or stays what it is (`listKindsAt`). A VPS becomes a dedicated server at home.
  - The scope of its private addresses changes between `private` and `lan`, `is_home_gateway` is cleared, and at home `detected_location` too.
  - The location, and the identifier if the owner takes the new one, change as in `assignMachine`.
  - A rented server needs an active public address first.
- **The answers to "What is it?" on the page** are `possibleKinds` of `readMachine`. `listPossibleKinds` asks the same function as `updateMachine`,
  so the page offers nothing that the server refuses.
- **The home gateway** (`is_home_gateway`) must be a server at home that is always on and has an active address on the tailnet. There is one for each location, because a location is one home.
  Moving it to a location that has another one is refused. See "Machines at home" in `docs/architecture.md`.
- A machine is not found by a private address, so two of them can have the same one. The screens ask first and name the other machine (`listPrivateOwners`), because private ranges repeat between networks. The server does not refuse it.
- The location of a machine at home is suggested from the last one that was added there (`findHomeLocation`). Its address is never looked up.
- The migration `home_and_devices` made drafts and failed setups of these kinds, and those with the main role `nas`, active.

## Names and identifiers

- **The lowest free number is suggested**, not the one after the highest. A reserved `app99.nyc` would otherwise block
  the rest, and the number of a cancelled order is used again (`DECISIONS.md` 61).
- A number is also taken by a machine that kept its old identifier after a change of role or location: the row still
  holds its `sequence` for the new pair, and that is unique.
- **A preview for the name of an existing machine is about that machine**, for a change of role or location. A screen
  that adds a new machine must also ask `checkName`, which says that the name is taken.
- The role `mgt` is recognized by its code, so that code must not be changed.
- A preview keeps nothing free. Two orders can see the same identifier, and saving the second one fails.
- **The list of reserved names holds the machines that the owner has already.** Its names and identifiers are never suggested, and
  only the machine that has one gets it: the Fleet host when it is registered, and one that is added with its address
  after the owner confirms that it is that machine (`usesReservedName`). An order cannot use such a name, because its machine does not
  exist yet.
- `releaseReservation` takes the name off the list in the same transaction. The machine is offered the identifier that is reserved
  with the name when it fits its role and location. If it gets another one, the reserved one goes into its history, so that it stays
  blocked.
- Words in `data/reserved-words.txt`, and the names of roles and of common or used cities, are only left out of the
  suggestions. The owner may type them.
- A provider is free text. While typing, Fleet offers the names that a machine has now (`listSuggestions`), and a name that
  differs only in capitals becomes the one that exists, so machines can be grouped and filtered by provider. A row of
  `provider` that no machine uses any more is kept but not offered.
- Fleet does not yet warn about a name that exists in DNS or on the tailnet when it is chosen. The review before a setup shows one in DNS, and it stops the creation
  of the machine's records later.

## Locations

- `region` is a UN/LOCODE code such as `NY`, but the address lookup has names such as `New York`.
  `src/server/locations/regions.ts` translates them for Australia, Canada, Germany and the US, where many cities share a
  name. In other countries the region is not compared, and Fleet asks when several cities fit.
- The search finds a city without its accents, and with `St`, `St.` or `Saint`, also before a hyphen. The list mostly
  has English names: `Munich` is not found as `München`.
- `in_use` stays on while any identifier has the code, so the code of such a place cannot change.
- A few cities have another name in the lookup, listed by UN/LOCODE in `placeNames.ts`. After the owner renames a
  city, the lookup no longer finds it, and says that it disagrees when the owner chooses it.
- `machine.detected_location` is what the lookup said when the machine was added, and `detected_location_source` who said it. Null there with a place is from before `0012_address_lookup`, and then it was DB-IP. One from GeoLite2 is looked up again every hour on Fleet's own machine, because of its license, and one from iplocate.io when its key is removed. The others stay. A source without a place means that no database could be read, and that the worker looks again within an hour.
- **An answer of iplocate.io is kept** as long as a machine has the address, and a day longer. Removing the key deletes them. It replaces a row of GeoLite2, never the other way round.
- The provider that iplocate.io names is only suggested in the form for a new machine. Nothing copies it to `machine.provider_id`.

## DNS records

See "Names of machines in DNS" and "Domains and their records" in `docs/architecture.md` for the code.

- `domain`: one row for each domain that the key of Porkbun sees. One that it no longer sees goes, unless it is managed or has records or a history.
  **`managed` is the only place that says whether Fleet may read and change the records.** The base domain has it on from its first use. `nameservers_ok` is asked again
  each time a job makes names, until it is true.
- `dns_record` holds all records of the managed domains, as they were at the last reading. `owner` is `fleet` for those that Fleet made or took over, and
  `external` for all others. The only change that code makes to those at Porkbun is to delete an extra A or AAAA record when the owner asks for it.
- **Who writes which column.** A reading finds a row by `external_id`. For a record of others it sets the values of Porkbun (`type`, `name`, `content`, `ttl`, `prio`), and for one of Fleet only `ttl` and `outside`. `last_synced_at` changes
  each time, and `updated_at` with it. All other columns stay.
- **A job writes back all of `RecordLink`** (`savedRecord.ts`), which holds what only Fleet knows: the machine, the address, the reach, the entry and the purpose. They are as they were when the job was queued, and `columnsOf` puts them into the
  row when the change was made. So a value that the owner can change in the meantime must not be in `RecordLink`, but in a column of its own, which a job then leaves alone. One gap stays: when Porkbun refuses a change, `undoChange`
  puts back the whole row as it was right before the request.
- **When a row goes,** with everything that only Fleet knew about it:
  - A record of others: Managed is turned off, or it was deleted at Porkbun and the next reading sees that. One with a deletion that has no answer yet stays when Managed is turned off.
  - Any record that Fleet deletes at Porkbun, and a new one whose creation was refused or never arrived.
  - A record of Fleet that was deleted at Porkbun stays, with `outside`, until the owner keeps the deletion. **Restore Fleet's version** makes the record again in the same row. A name of a machine
    goes already when `publishMachineNames` finds it gone, and is made again as a new row.
  - **Undo of a deletion makes a new row** with a new ID. It has what is in `SavedRecord` and nothing else. The history of the old row has no `dns_record_id` any more.
- A deleted record of Fleet that is being made again has no `external_id` and keeps `outside`, so that the owner is asked again when it is never made.
- `outside` is what is at Porkbun when somebody changed or deleted a record of Fleet there, until the owner has chosen. The other columns keep what Fleet saved.
- `purpose` is `machine_name` for the names of machines. `publishMachineNames` touches no others.
- **The CNAME of the identifier has a `machine_id` too**, and so the mode `primary`, although its content is the machine's name and no
  address. Look at `type` before working out `content` from an address.
- A and AAAA of a name share a `group_id`. Other records have none.
- `machine_id` is the machine whose address the record has. `runs_on_machine_id` is the one that the service runs on, only when that is another one.
- `external_id` is null, and the `dns_change` is `pending`, from before a request until its answer. The next call settles it.
- `dns_change.before` and `after` are a `SavedRecord` (`savedRecord.ts`): the values and what only Fleet knows, such as the machine. Null for a record that is
  created or deleted. Rows of Fleet 0.1 have only `{type, name, content}`.
  `before` is what was at Porkbun, also when Fleet had saved something else.
- `dns_change.save_id` is the same for everything that was saved at once. Rows of Fleet 0.1 have none.
- What the last reading found out about the domains themselves is the setting `dns_reading`.

## Rules that code must keep

The database does not check these.

- The number is unique for a role and location too, also when the identifier says something else. Look at `sequence`, and
  not only at identifiers, when suggesting the next one.
- Clear `location.in_use` with `releaseUnusedLocations` when a machine leaves. It keeps the code of a place that any
  identifier was made with.
- Set `location.in_use` when a machine first uses a location. Codes are unique only among locations in use, so this can
  fail, and the owner then has to choose another code.
- Look in `reserved_label` before giving out a name or an identifier. Nothing else refuses them. `labelRules.ts` does it
  for saving, and `src/server/naming/` for suggesting.
- When a machine is retired, set its addresses to `missing`. Otherwise its public address blocks the next machine
  that gets it.
- Update rows of `service` in place. Deleting and adding them again empties `monitor.service_id` and
  `dns_record.service_id`.
- Set `machine.accepts_new_services` for a machine with the role `app`. The column's default is no.
- Refuse to retire a machine while DNS records point at it, and offer to move them first. Those are the rows with its ID in `machine_id` or `runs_on_machine_id` whose
  `purpose` is not `machine_name`. Only deleting it is refused by the database.
- `dns_record.machine_address_id` must be an address of `dns_record.machine_id`.
- Do not change the code of a role in use. Identifiers would keep the old one.
- Store IPv6 addresses in one spelling (RFC 5952), or the same address can be there twice.
- Do not list the main role in `machine_role`.
- **Removed today:** rows of `schedule_run` that started more than 90 days ago, except the last one of each task, and rows of `poll_hour` of hours before that, after each nightly backup that worked
  (`removeOldRuns`). With the backup switched off nothing is removed.
- `monitor_result` is kept for 7 days and `monitor_result_hour` for 1 year. `rollUp` removes them, once an hour.
- **Not removed today:** no other table is cleaned by age, also not `event` and `job`.
- `monitor_result_hour` holds only hours that are over. What came after `uptime_rolled_until` is counted from `monitor_result`, so nothing counts twice.
- `locations_failing` of `incident` has names of machines and not their IDs, so that an old outage still says where it was seen from. That of `monitor_state` has IDs: during an outage Fleet compares them with the next look, and a machine can get another name meanwhile.
- `monitor.address_family` can be `both`. A result, a state and an incident are always of one family.
- `sftp_endpoint` holds no password: it is in the sealed file `integrations/sftp-<machine id>`. `status` has the values of `ssh_access.status`. Whoever builds deleting a machine has to delete that file too, as `removeSftpAccess` does.
- `certificate` holds no private key: it is with the certificate in the sealed file `certificates/<id of the row>`. Whoever deletes a row deletes that file too (`removeCertificateFiles`). Nothing writes these two tables yet.
- `certificate.fingerprint` and `certificate_target.delivered_fingerprint` are SHA-256 in capital letters with colons, as `fingerprint256` of Node gives it. `delivered_fingerprint` is what the machine served, not what was sent.
- `certificate_target.external_id` is the ID of the certificate in Dokploy. Each server has one of its own. `proxy` is `caddy` or `nginx`, only for the method `files`. TypeScript has the list, but the database does not check it.
- `watched_folders` has what the owner entered and, in `lastChangeAt`, what Fleet saw. Read the row again in the transaction that saves it. `capacity_gb` counts in 1024³ bytes.

## What is detected

`applyDetection` in `src/server/detection/` writes it from the output of `fleet-audit`. The owner never types it.

| Column | From | Notes |
|---|---|---|
| `os`, `arch`, `virtualization` | `system` | `kvm` also stands for QEMU, Amazon and Google. A container other than LXC, and other virtual machines, are `other` |
| `threads`, `cpu_model`, `cpu_ghz` | `hardware.processor` | The highest speed. Null when the machine does not say |
| `ram_mb` | `hardware.memory` | What the system can use, a little less than was bought |
| `disks`, `disk_total_gb` | `hardware.disks`, `hardware.filesystems` | In units of 1024³ bytes, as `df -h` shows them, so a disk sold as 2 TB is 1863 GB. Disks below 1 GB are left out |
| `tailnet_name` | `tailscale.name` | The full name that the machine really has on the tailnet. Before it is known, the Fleet host has its short name |
| `specs_source`, `specs_detected_at` | | `none` until something of the first four rows was read |

- **What could not be read keeps its old value.** Null is only written when the machine says that it does not know. An older
  `fleet-audit` without the section `hardware` still gives addresses: the button in Fleet does not update it.
- **Private addresses of Docker's bridges are not saved,** also not of `br-fleet-worker`, which `fleet-audit` before 1.7.1 reports as
  private. One that was saved is deleted at the next detection, unless a DNS record uses it.
  A public address on such a bridge is saved, because the internet can reach the machine there.
- **A change becomes one event** (`machine_detected`, by `fleet`), not the first detection. RAM and disk space keep their old value
  while they differ by 2% or less, because a new kernel keeps a few megabytes more or less. Addresses and the tailnet name are in it too.
- The kernel, cores, sockets, swap and everything under "Disks" are only in `system_details`. See "System details".
- `machine.updated_at` stays as it was. It decides whether a form that the owner has open can be saved.

### System details

`describeSections` (`src/server/systemDetails/`) makes eleven sections out of an audit, and `saveDetection` saves them, so every setup, full check and lockdown does.
`items.ts` has the form of what is stored, and `parts.ts` how the owner reads each part.

- **One row for each version of a section.** The present one is that with the newest `first_seen_at`, and it is whole. An older one is stored as `{ "difference": … }`, the way back
  from the version after it. **Read an older one only through `readSystemDetails.ts`:** alone it means nothing. Deleting from the oldest side is safe, deleting one in the middle is not.
- **What is under a key `now` or `space` makes no version** and is only kept for the present one: used space, the state of a container, the next run of a timer, a port that a program gets by chance.
- **`now` at the top of a section** holds what the last reading could not see: `unread`, `partial` and `kept`. A part that was never read has no key at all.
- **Nothing is "gone" because it could not be read.** An unread part keeps its value, and so does a field that an incomplete answer leaves empty. A section of which nothing was read yet has no row. An incomplete list keeps the items that are not in it. Only when it is incomplete for the same reasons
  as the time before does a missing item count as gone, because then Fleet was as blind before. Without this, a user that was removed would never be noticed on a machine whose list is always incomplete.
- **A restart of Docker makes no version.** Left out or made equal: `veth` and similar interfaces, the hardware address and state of Docker's bridges, containers of Swarm (stored under the name of the service),
  ports from 32768 to 60999 that a program or Docker chose, the sockets of `docker-proxy`, and the order of every list from Docker. A TCP port in that range on which a program itself answers
  others stays exact, and so does one of a container that the owner asked for: `requested_port` in `containers.containers`. When the containers cannot be read, their ports count as unread too. While a container is down that Docker should start by itself, its ports count as unread.
- **An answer that is older than the saved one is ignored.** One of the same moment replaces it.
- **Limits, because the machine decides what it sends:** 1,100 characters for a text, 10,000 items for a list, 5 MB of older versions for a section. The oldest go first.
- **Kept for a year** after they were replaced, by `removeOldVersions` in the reader `systemDetails.ts`.
- **Size,** measured with 100 made-up machines of 900 packages and 15 changed packages every 3 days for a year: 64 MB, and each nightly copy as much. A search takes 0.1 to 0.3 seconds,
  during which `web` answers nothing else.

### Proxmox nodes and their guests

`saveProxmox` in `src/server/detection/saveProxmox.ts`, called by `applyDetection`, writes them: during the setup of the node, and every
5 minutes after it (see "Reading Proxmox nodes" in `docs/architecture.md`). Fleet shows guests, and never logs in to one or changes it.

| What | Where |
|---|---|
| Version and storage | One row in `snapshot` with the integration `proxmox`, overwritten each time. The type is `ProxmoxFacts` in `src/server/machines/proxmoxFacts.ts` |
| Each guest | One row in `guest` for each number (VMID) of a node, with its kind, name, state, cores, RAM, disks, bridges and addresses |

- **Only a machine with the main role `pve` gets guests.** On any other one `saveProxmox` keeps the version and the storage, and `readMachine` gives a `roleNote`,
  which the page shows. It gives one also for a machine with that role on which Proxmox was not found. Neither changes the role.
- **A guest that is gone gets the time in `gone_at`,** and its row is removed at a look 7 days later (`goneGuestMilliseconds`). A list with gaps, or no answer,
  marks nothing.
- **Proxmox gives the number of a deleted guest to a new one.** Another kind, or another name after the old one was gone, is a new guest with a new row.
  A guest that is deleted and replaced by one of the same kind between two looks continues the old row under the new name, without its addresses.
- `guestsReadAt` in the snapshot is the time of the last list of guests. The node can answer while they cannot be read.
- New and gone guests are in an event of the node. The first guests of a node, a new name and another state are not.
- **Addresses are only shown.** They are no rows of `machine_address`, so a guest never keeps a machine from having an address, and a
  VM that the owner rents out or sets up can be added as a machine too. An address stays while its network card is there but could not be read in full:
  see `complete_families` in `docs/bootstrap.md`. So a VM with DHCP that is switched off shows its last one.
- `cores` is null for a container without a limit, and `disk_total_gb` when the size of one disk is not known.

### Disks

`machine.disks` is the short form: one entry for each disk, for the events and for a machine with an older `fleet-audit`. The Disks tab
reads two sections of `system_details`, with their shapes in `src/shared/documents.ts`:

| Section | Holds |
|---|---|
| `disks` | Each disk with model, serial number and partitions, and the groups made of them: RAID, ZFS, LVM, and Btrfs over several disks |
| `filesystems` | Each mounted filesystem with its size, used and free space. A partition finds its own by the place where it is mounted |

- **What is under the key `space` makes no new version.** It changes all the time, so the row with the same rest gets the new numbers.
- **Events have one line for each disk** that is new, gone, has another size, or joined or left an array. Disks are compared by serial
  number first, because names such as `sda` can change places at a restart. A disk that only got another name is no change. The first
  time that disks are known there is no event.
- **A serial number is never in an event or a log.** It is in `machine.disks`, in the section `disks`, and on the page.
- `disks` is saved only when `fleet-audit` reports partitions and groups, and `filesystems` only when every one could be measured. When
  the section is about other disks than `machine.disks`, the page shows the short form.
- The places where a filesystem is mounted are part of a version. A machine that mounts and removes ZFS datasets all the time, as Docker can,
  gets a row for each such change that is seen.
- When a program such as `zpool` cannot be asked for once, the group loses its level until the next time, and that makes a version more.

### Addresses

- **`source` becomes `detected` once an address was seen on the machine,** also when the owner typed it. It could not be
  removed for good any more. Its label stays, and so does the primary mark.
- `last_seen_at` is null for an address that was never seen on the machine, such as one that the provider translates. Only an
  address with a value there can become `missing`. The owner can enter a missing one again: the row stays, with its label, and becomes `active` with the source `entered`.
- **Primary:** Fleet only chooses when a family and scope has no active primary. It takes the address used for outgoing traffic,
  and otherwise not the provider's internal one. When the primary one goes missing, another active one gets the mark and keeps
  it when the first comes back, because nothing records who chose it. An address that the owner adds gets it too.
- A public address that another machine has is not added. The log of the caller says so. The other machine loses it when it
  is looked at itself, or when it was not seen with it for more than 2 days. One that the owner typed there and that was never
  seen has to be removed by hand.
- `private` from `fleet-audit` is stored as `lan` for a machine whose `hosting` is `home`, and so is a typed one. Both kinds of
  address use `src/server/machines/addressScope.ts` for that. The ranges are there for typed addresses and in
  `classify_address` of `fleet-audit` for detected ones, which knows the interface.
- `prefix` of the `lan` IPv4 address gives the home network, from which SSH stays open. No column holds it, only the `job.parameters` of a lockdown: see "Closing public SSH" in `docs/architecture.md`.
- `prefix` of an IPv6 address gives the range on the page. **It is the range of the network, not what belongs to the machine:**
  DigitalOcean sets 64 there and gives a machine 16 addresses.

`evidence` says why Fleet thinks that a private address has a certain use. The page shows it as a sentence, made by
`describeAddressPlace` in `src/shared/addresses.ts`. From strong to weak:

| Value | Means |
|---|---|
| `cloud_init_anchor`, `cloud_init_private` | The provider's data calls it that. See "What the provider says about addresses" in `docs/bootstrap.md` |
| `shared_interface` | A public address is on the same interface |
| `separate_interface` | A virtual machine, and no public address is on the interface |
| null | Nothing is known. Always so for other scopes |

Every sentence must stay true when the conclusion is wrong, so it names the interface and never hides an address. The owner's
label takes its place.

`reverse_names` has the names from reverse DNS. Null means that no lookup was answered yet, and an empty list that there is no
name. A lookup without an answer changes nothing, so `reverse_looked_up_at` is always the moment of the names that are there.
Only public addresses are ever looked up.

## Jobs

`claimJob` takes the oldest queued job of a known type in a single statement, so two callers never get the same one. A
machine has at most one running job, because two would share its automatic undo (`DECISIONS.md` 27). An index enforces it.

When the worker starts, it marks jobs still `running` as failed. This is correct only with **one worker**: a second one
would fail the jobs of the first.

| Column | Rule |
|---|---|
| `job.parameters` | `optionalStepProblems`, by step why a setup ended without Dokploy or Pulse; `accessId`, the row of `ssh_access` that the job uses (absent for the jobs about names and domains, which log in nowhere), for a setup or a login test the `fingerprint` that the owner confirmed and `hasLoggedIn` once a login worked, for a reading that found another host key `changedHostKey`, and `failureReason` of the last failure. For closing public SSH `mayRestart`, and at home the `homeNetwork` that the owner confirmed. For `preview_change`, `fix_check` and `change_firewall` the `change`, the `finding` that it puts right, and the `preview` that the owner saw, with its hash. For `change_records` and `point_name` the `save`: the changes, with what the owner saw. For `check_service` the `check`, and afterwards the `checkResult`. For `install_updates` the `updateScope`. For `update_machines` the `updateRun`: the machines in their order, how far each is, its job, and the findings that were open before. For a restart in the window of a machine `restartUntil`, the end of the window, and once it begins `restart`: when it was sent, the boot ID before it and what ran. For a job that looks again later `notBefore`, in milliseconds since 1970: it is `queued` until then, and its step `pending` with a `started_at`. The time 0 means at once, before all others. While it waits for DNS `silentLooks`: how often each nameserver did not answer, one look after the other. For a job that the worker went on with after a stop `timesContinued`. Never a secret |
| `job.status` | `cancelled` while a step is still `running` means that the worker has not let go yet. The machine stays taken |
| `job.queued_at` | When it was last put into the queue: at first, by **Run again**, or because the worker goes on with it after a stop. Not when it only looks again later. The wait before a start is counted from it. Null for a job of an older version, whose wait is not shown |
| `job_step.output` | Lines, only ever added to. Running a step again adds a line that says so. Secrets are hidden before it is saved |
| `job_step.error` | The sentence for the owner, also for a `skipped` step, one that looks again later, and a `succeeded` one that found something worth saying |

**There is no `interrupted` in the database.** It is a failed step whose `error` is `interruptedNote` (`claimJob.ts`), and pages
show the job that way.

## Logging in

- `ssh_access` has one row for each address, port and user of a machine. `host_key` is the first host key
  that was read **there**, null until then, and later the one that the owner accepted with a login test or a setup. **A changed one does not replace it:** the status becomes
  `host_key_changed`, and the new key waits in `changedHostKey` of the job that read it until one of these accepts it.
  **`host_key` alone does not say that a login has worked.** That is known from a row with this key that Fleet can use, or from a job of the machine with
  this `fingerprint` and `hasLoggedIn` in its `parameters` (`hasLoggedInWith`). `runOnMachine` sets it right after the first login. Jobs of older versions
  have no `hasLoggedIn`; there a first step that succeeded says the same. So deleting old jobs would lose the alarm for new addresses. Older versions copied the key of another address into new rows;
  such a copy is ignored, because no `read_host_key` job of that row found it. A job uses
  `host_key` only while it has the fingerprint in its `parameters`. `unreachable` means that the way worked before, or
  that the roles are about to open it. Only rows with `fleet_key` that are `working`
  or `unreachable` are used again. A new setup removes the other rows, because the
  machine may have been installed again.
- `method` is `fleet_key` for every way that Fleet can use alone. Root on port 22 of a tailnet IPv4 address is Tailscale SSH, which
  needs no key: `isTailscaleSsh` in `src/server/ssh/access.ts`.
- `fleet_key` has the public parts, one per type without `retired_at`. The worker compares them with the files at each start,
  and the files win. The private parts are files: see `docs/security.md`.
- Refused logins are counted from the events of type `login_refused`.

## Schedules

`src/server/schedules/schedules.ts` reads and writes both tables. How to add a task, and when it runs, is under "A scheduled
task" in `docs/architecture.md`.

| Column of `schedule` | Means |
|---|---|
| `task_key` | A key of `taskDefinitions` in `src/shared/schedules.ts`: today `fleet_backup`, `fleet_release_check`, `specs_refresh`, `proxmox_refresh`, `domains_read`, `location_database_refresh`, `geolite_refresh`, `pulse_read`, `dokploy_read`, `tailscale_read`, `network_read`, `truenas_read`, `monitors_check`, `heartbeat_send`, `home_ports_check`, `daily_summary`, `notifications_send` and, for each machine, `full_check`, `quick_check`, `automatic_updates`, `restart_window`, `kernel_check`, `hardware_check`, `disk_test_short`, `disk_test_long`, `benchmark` and `steal_read`, and for each SFTP storage `sftp_login_check`, `sftp_folders_check` and `sftp_space_check`, and `log_space`, `log_counts` and `log_silence` for the logs. One with `isBuilt: false` there is not in use yet and has no row. Plain text without a list in the database. The worker ignores a name that it does not know |
| `machine_id` | Null for the tasks of Fleet itself and for the default of a task that runs on each machine. A row with a machine wins over the default, also when it is off |
| `enabled` | False switches the task off |
| `cron_expression`, `interval_seconds` | Exactly one is filled. The database refuses both or none |
| `window_start`, `window_end` | Minutes after midnight in UTC between which the task may start. `cron_expression` is in UTC too. The end can be before the start, for a window over midnight |
| `applied_at`, `apply_problem` | Only for a schedule that the machine keeps itself (`automatic_updates`): when it was last saved there, and why that failed. Only in the machine's own row. What the role wrote last on each machine, also without such a row, is in `snapshot` (`automatic_updates`) |

At its start the worker adds a row that is missing, switched on. An existing row is not changed, so the row counts and not
the code. The only exception was the one conversion to UTC: see `schedules_in_utc`.

| Column of `schedule_run` | Means |
|---|---|
| `task_key`, `machine_id` | The task and its machine. There is no link to the row in `schedule`. Polls have no rows here: see `integration_state` and `poll_hour` |
| `due_at`, `started_at`, `finished_at` | When it should have started, when it did, and when it ended. The next time is counted from `started_at` |
| `result` | `running`, `succeeded` or `failed`. A run that was cut off becomes `failed` at the next start of the worker. `skipped` when it could not do its work and that is no failure, such as a job that worked on the machine |
| `skip_reason` | Why it was skipped, for the owner. The reason of a failure is only in the log of `worker` |
| `timings` | What it waited for, the parts of each login, and whether it was cut off: `RunTimings` in `src/shared/diagnostics.ts`. Null when there is nothing to tell, and for runs of older versions. Only numbers, reasons from a fixed list and IDs of machines. Removed with its row |

`schedule_run_times_index` and `job_step_times_index` are for Settings > Diagnostics. The first has all that is counted, also three values of `timings`, so damaged JSON cannot be saved there: see "The graphs of Diagnostics" in `docs/architecture.md`. `schedule_run_started_at_index` finds the first record. The second has every column that is counted, because `output` comes before the times in a row and can be long.

| Column of `poll_hour` | Means |
|---|---|
| `task_key`, `hour` | The poll, and when the hour begins in UTC. One row for both. A run is in the hour in which it started |
| `runs` | All of them. Those that were skipped or interrupted are only in this number |
| `succeeded_runs`, `failed_runs`, `succeeded_time`, `failed_time`, `slowest_succeeded`, `slowest_failed` | Exact, in milliseconds. Zero without such a run |
| `succeeded_buckets`, `failed_buckets` | How many runs took about as long, such as `{"66":118,"67":2}`, by the number of `bucketOf` in `durationBuckets.ts`. **Changing the width of a bucket makes the saved ones wrong** |
| `last_at`, `last_state` | When the last run started, and how it ended |

## Checks and notifications

`expected_state` and `check_result` are filled by the checks ("Checks" in `docs/architecture.md`). They call `notify`, and the sender uses `notification`. Readers of the audit fill `update_state` and `firewall_state`, and the polls `integration_state`. What the columns are for:

| Column | Means |
|---|---|
| `expected_state.expected` | `{items: [{id, value, origin?, missingSince?, answeredAt?, review?}]}`. `review` is `needed` for users, keys and sudo rules that a setup found and Fleet did not make, until the owner has looked at them, and then `done`. For a rule that holds everywhere only the accepted exceptions. `set_by` is `setup` for what Fleet saved itself, also after a job |
| `check_result.actual` | `{items, problem, notChecked, isReviewed}`: all that is there, why something could not be read, and what nobody looked at. `src/server/checks/compare.ts` has both forms |
| `check_result.differences` | A list of `CheckDifference`: each thing that is not as expected, with an ID that stays the same, so that a second new user is a new finding |
| `check_result.unknown_since` | Since when the check cannot run. Null while it can. After 24 hours it is a finding of its own |
| `check_result.last_known_status`, `last_known_severity` | What it was before that, so that a machine that does not answer hides no open finding |
| `firewall_state.ipv6` | Whether the firewall covers IPv6 too |
| `update_state.held_packages`, `paid_plan_count` | Names of packages that are held back, and how many security updates need a paid plan |
| `update_state.restart_needed_since`, `last_auto_success_at` | For the warnings about a restart that waits for long and updates that fail for days. `packages` has `firstSeenAt` for each package. It stays when a newer version comes out, and starts again when an update becomes a security update |
| `update_state.security_count`, `other_count` | Null when the machine could not say, never zero. `packages` then keeps what was known |
| `notification.severity` | Whether it is sent alone (critical, or null when it is about no finding) or waits for the daily summary |
| `notification.dedupe_key` | Unique. The same finding is put there once |
| `notification.next_attempt_at`, `attempts`, `last_error`, `sent_at` | For the page and the sender. `sent_at` ends it, also when it is in a daily summary (then it is the moment in the key of that summary) or may not have arrived (then `last_error` is set). `next_attempt_at` counts only for a message that an address refused. Every other pause belongs to the address (`notification_target_*`) |
| `notification.deliveries` | For each address (`webhook`, `ntfy`, `discord`) whether the message is `sending`, `sent`, `unknown` or `refused`, or `{ failures }` with how often the address failed on it without saying why. Only the worker writes it. Null when no address has it yet, and again once Fleet is done with the message |
| `notification.findings` | The findings of checks that the message told about: `ToldFinding` in `src/shared/notifications.ts`. `firstSeenAt` is part of what identifies one. Null for a message about anything else, and for one from before `0011_notification_panel`, whose findings the panel takes from its text. Whether one is still open is never saved here |
| `notification.read_at`, `dismissed_at` | Only for the panel Notifications, and filled by the owner. A dismissed row stays, because the sender and the daily summary need it. Whoever reads the outbox for sending must not look at them |
| `integration_state.last_attempt_at`, `last_success_at`, `problem` | The next poll counts from the first. `problem` is null after a good answer, and `last_success_at` stays when a poll fails |

## Migrations

- `pnpm db:generate` writes them, `web` applies them at start, and `pnpm db:migrate` applies them by hand.
- **Never change a migration that is on `master` or on the branch of the current phase** (`phase-4` now). Databases that have it will not run it again.
- **A work branch adds at most one migration, made last** (rule 12 of `AGENTS.md`). The phases 3a to 3d share `0009_uptime_and_sftp`, which was made before them, so none of them makes one. It adds `address_family` without a default, which SQLite refuses for a table with rows. That is safe only because no version ever wrote a result or an incident. `0011_notification_panel` came later, from the work on that panel, and `0012_address_lookup` from the location lookup. `0013_poll_hours` is from the graphs of Diagnostics. Phase 3 has three: `0006_monitoring` from the foundation, `0007_diagnostics` from Diagnostics, and `0008_parked_state`, which the lead made at the end. The other packages were told to make none and to ask the lead: that was the way of that phase only. The Phases 4 and 4b share `0010_services_and_certificates` from their foundation in the same way. If another work branch got its migration into the branch of the phase first: rebase on that, take its
  `drizzle/` in full, run `pnpm db:generate` again. Do not merge `drizzle/meta/` by hand.
- **Do not add a column and a new check to the same table in one migration.** Drizzle then copies the new column from the old
  table, where it does not exist, and SQLite takes its quoted name for a text. That is why `machine_address.evidence` has no
  check in the database.
- Drizzle silently skips a migration dated before the newest applied one. Fleet stops with an error instead, and a
  test checks the order. Another test fails when the schema has changes without a migration.
- **A migration that moves data must not stop at a value that it cannot read,** or the update fails on that machine. SQLite's JSON functions stop
  at damaged JSON, and `json_type` too: ask `json_valid` first, in a `CASE` of its own. `0008_parked_state` is an example. What it could not keep goes into an
  event of the type `database_migrated`, without the value. `migrateDatabase` returns these as `losses`, and `web` logs them.
- **State goes into `setting` when there is one of it for all of Fleet.** What belongs to a message, a machine or a job gets a column or a table.
  `homes_without_gateway` is the exception: a few homes, for a day at most.
- Foreign keys are off while migrations run, because rebuilding a table would delete the rows that refer to it. They
  are checked afterwards, and at every start. Fleet does not start when a row refers to nothing.
