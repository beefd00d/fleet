# Fleet: Data model

| | |
|---|---|
| Version | 0.3.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 19:50 CST |

The tables are in `src/server/database/schema/`. The lists of allowed values are in `src/shared/values.ts`, and the shapes
of JSON columns in `src/shared/documents.ts`. Most tables have no code that fills them yet. `role` and `location` start
filled: see "First data".

## Conventions

- Every table has `id` (UUID), `created_at` and `updated_at`. Drizzle fills them, so plain SQL has to do it itself.
- A moment is milliseconds since 1970 in UTC. A day without a time is `YYYY-MM-DD`.
- Null means unknown. For yes-or-no values too: `disk_health.smart_ok` null is not a failure.
- Money is in cents (`machine.price_cents`). The spec calls it `price_amount`.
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
| `setting` | The owner's choices in Settings, by key | |

### Machines (`machines.ts`)

| Table | Holds | Relations |
|---|---|---|
| `machine` | One row per machine | main `role`, `location`, `provider`, parent `machine` |
| `identifier_history` | Identifiers that must never be used again | `machine`, null once deleted |
| `tag`, `machine_tag` | Tags | `machine` |
| `machine_role` | Additional roles, never the main one | `machine`, `role` |
| `machine_address` | IP addresses | `machine` |
| `ssh_access` | How Fleet logs in | `machine`, and the one it goes through |
| `sftp_endpoint` | Storage reached over SFTP, at most one per machine | `machine` |
| `integration_link` | A machine's id in another system | `machine` |
| `snapshot` | Latest answer of an integration, overwritten | `machine` |
| `discovered_item` | Things an integration found that are not in Fleet | |
| `traffic_period`, `traffic_counter` | Traffic per billing period, and the last counter read | `machine` |
| `guide_progress` | Steps of a guide that are done or overridden | `machine` |

### Checks (`checks.ts`)

| Table | Holds | Relations |
|---|---|---|
| `expected_state`, `check_result` | What should be, and the latest that is, per check | `machine` |
| `system_details` | Versions of each section of what a machine reports | `machine` |
| `firewall_state`, `update_state` | Latest state, one row per machine | `machine` |
| `benchmark_run` | Every run, with the machine as it was then | `machine`, null once deleted |
| `disk_health` | One row per disk and day | `machine` |

### Services, monitoring and domains (`services.ts`, `monitoring.ts`, `domains.ts`)

| Table | Holds | Relations |
|---|---|---|
| `service` | Cache of what runs on a machine | `machine` |
| `log_ignore_rule` | Log lines to leave out | `machine`, or all when null |
| `monitor`, `monitor_location` | What is checked, and from which machines | `machine`, `service` |
| `monitor_result`, `monitor_result_hour` | Single results, and their sum per hour | `monitor`, `machine` |
| `incident` | Outages, at most one open per monitor | `monitor` |
| `domain`, `dns_record`, `dns_change` | Domains, records, and their history for undo | `machine`, `machine_address`, `service` |
| `certificate`, `certificate_target` | Certificates, and where they are delivered | `machine` |

### Work (`work.ts`)

| Table | Holds | Relations |
|---|---|---|
| `job`, `job_step` | Work for the worker, and its progress | `machine`, or null |
| `event` | What happened, only ever added to | `machine`, null once deleted |
| `schedule`, `schedule_run` | When tasks run, and the last runs | `machine`. Null in `schedule` is the default for all |

## Rules the database enforces across rows

These are triggers in `src/server/database/triggers.ts`. `web` installs them again at every start. They are **not in the
migrations**, because Drizzle rebuilds a table to change it and SQLite then drops its triggers silently.

- A parent is a Proxmox node or a TrueNAS system, never the machine itself or one below it.
- A VM or container has the hosting of its parent. Changing the parent's changes theirs. A new one must be given it.
- A new identifier matches the role, number and location. After a change of role or location the old one may stay,
  because the owner is only offered a new one.
- An identifier in `identifier_history` cannot be used again or removed. Changing one, or deleting its machine, adds it
  there. While a machine is `awaiting_ip` both give the identifier back, so a machine with one cannot return to that state.
- The central machine cannot be deleted. A constraint also keeps it from being retired.
- A location's code cannot change, and `in_use` cannot be turned off, while a machine uses it.
- An event cannot be changed or deleted.

`openDatabase` turns on `recursive_triggers`. Without it, `insert or replace` gets around these rules. Always open the
database through it.

## First data

`web` calls `seedDatabase` after the migrations. The first time it adds 6 roles and about 116,000 locations in one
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

## Names and identifiers

- **The lowest free number is suggested**, not the one after the highest. A reserved `app99.nyc` would otherwise block
  the rest, and the number of a cancelled order is used again (`DECISIONS.md` 61).
- A number is also taken by a machine that kept its old identifier after a change of role or location: the row still
  holds its `sequence` for the new pair, and that is unique.
- **A preview for the name of an existing machine is about that machine**, for a change of role or location. A screen
  that adds a new machine must also ask `checkName`, which says that the name is taken.
- The role `mgt` is recognized by its code, so that code must not be changed.
- A preview keeps nothing free. Two orders can see the same identifier, and saving the second one fails.
- Reserved names and identifiers are never given out, with one exception. When the central machine is registered, a
  reservation with its name is its own.
- Words in `data/reserved-words.txt`, and the names of roles and of common or used cities, are only left out of the
  suggestions. The owner may type them.
- Fleet does not yet warn about a name that exists in DNS or on the tailnet, because it reads neither.

## Locations

- `region` is a UN/LOCODE code such as `NY`, but the address lookup has names such as `New York`.
  `src/server/locations/regions.ts` translates them for Australia, Canada, Germany and the US, where many cities share a
  name. In other countries the region is not compared, and Fleet asks when several cities fit.
- A few cities have another name in the lookup, listed by UN/LOCODE in `matchLocation.ts`. After the owner renames a
  city, the lookup no longer finds it, and says that it disagrees when the owner chooses it.

## Rules that code must keep

The database does not check these.

- Set `location.in_use` when a machine first uses a location. Codes are unique only among locations in use, so this can
  fail, and the owner then has to choose another code.
- Look in `reserved_label` before giving out a name or an identifier. Nothing else refuses them.
- When a machine is retired, set its addresses to `missing`. Otherwise its public address blocks the next machine
  that gets it.
- Update rows of `service` in place. Deleting and adding them again empties `monitor.service_id` and
  `dns_record.service_id`.
- Set `machine.accepts_new_services` for a machine with the role `app`. The column's default is no.
- Refuse to retire a machine while DNS records point at it. Only deleting it is refused by the database.
- `dns_record.machine_address_id` must be an address of `dns_record.machine_id`.
- Do not change the code of a role in use. Identifiers would keep the old one.
- Store IPv6 addresses in one spelling (RFC 5952), or the same address can be there twice.
- Do not list the main role in `machine_role`.
- A machine named by a DNS record cannot be deleted. Change or remove the record first.
- Old rows are not removed yet: `monitor_result` (7 days), `monitor_result_hour` (1 year), `schedule_run` (90 days).

## Jobs

`claimJob` takes the oldest queued job of a known type in a single statement, so two callers never get the same one. A
machine has at most one running job, because two would share its automatic undo (`DECISIONS.md` 27). An index enforces it.

When the worker starts, it marks jobs still `running` as failed. This is correct only with **one worker**: a second one
would fail the jobs of the first.

## Migrations

- `pnpm db:generate` writes them, `web` applies them at start, and `pnpm db:migrate` applies them by hand.
- **Never change a migration that is on the main branch.** Databases that have it will not run it again.
- **One migration per branch, made last.** If another branch got its migration in first: rebase, take `drizzle/` from the
  main branch in full, run `pnpm db:generate` again. Do not merge `drizzle/meta/` by hand.
- Drizzle silently skips a migration dated before the newest applied one. Fleet stops with an error instead, and a
  test checks the order. Another test fails when the schema has changes without a migration.
- Foreign keys are off while migrations run, because rebuilding a table would delete the rows that refer to it. They
  are checked afterwards, and at every start. Fleet does not start when a row refers to nothing.
