# Fleet: Build Specification

| | |
|---|---|
| Version | 2.21.0 |
| Created | 2026-12-28 12:17 CST |
| Last modified | 2027-01-01 10:24 CST |

## 0. Instructions for the builder

- Build in the phases in section 13. Finish and test one phase before starting the next. Each phase must leave a working app.
- "Must" is a requirement. "Default" is a choice you may change if you record why in `DECISIONS.md`.
- Check every external API against the current docs of the installed version before coding against it. Endpoints listed here are starting points, not guarantees.
- **This repository is public.** Never put the owner's real names, domains, addresses, machine details or secrets in code, tests, documentation, commit messages or issues. Use the example names in this file and `example.dev`. The owner's own data is entered in the installer or in Fleet and lives only in Fleet's database. The code must never need it.
- Pin versions of all dependencies, images and Ansible collections.
- Do not add features beyond this spec. Put ideas in `IDEAS.md`.
- Every documentation file you create must carry a version number, a created timestamp and a last modified timestamp. Increase the version on each change.
- If something in section 14 blocks you, ask. Otherwise use the stated default.

## 1. What Fleet is

Fleet is a private, single-operator web app that acts as the source of truth for all of the owner's machines: VPSs, dedicated servers, bare metal machines at home, TrueNAS systems, and Proxmox nodes with their VMs and containers.

It does three jobs:

1. **Inventory.** What each machine is, where it is hosted, what it is for, what it costs, and what it runs on.
2. **Bootstrap.** Takes a newly bought machine from "I have an IP" to named, in DNS, hardened, on the tailnet, monitored and ready for deployments.
3. **Single pane of glass.** Shows health, resource usage, deployed apps and recent log errors for everything on one screen.

### Non-goals

Fleet must not:

- Store CPU, RAM, disk or network history. Pulse does that. Fleet stores only uptime results.
- Store logs. VictoriaLogs does that.
- Deploy or build applications. Dokploy does that. Fleet reads from it and links to it.
- Buy or destroy machines at providers.
- Create or manage Proxmox VMs. It only discovers and displays them.
- Send metric threshold alerts. Pulse does that.
- Support multiple tenants or roles.
- Keep any software running on machines for its own use. It may add the small scripts described in this spec, and `fio` and `iperf3`, which run only during a benchmark. Make sure the `iperf3` package does not start its own server.
- Change a machine's setup because a scheduled check found a difference, unless the owner approves the fix.
- Decide or suggest where a service should run. It reports facts, and the AI agent or the owner decides.

## 2. Surrounding system

| Concern | Tool | Fleet's relationship |
|---|---|---|
| Private network, SSH | Tailscale, Tailscale SSH | Joins machines, reads device status |
| App deployment | Dokploy | Registers servers, reads apps and status |
| Host, Docker and Proxmox monitoring | Pulse | Reads. Bootstrap installs its agent |
| Logs | Two independent VictoriaLogs servers, fed by vlagent on each machine | Reads via LogsQL |
| Machine configuration | Ansible, in the repository's `bootstrap/` folder | Runs it. It also works without Fleet |
| Source code and images | Public GitHub repository and GitHub Container Registry | Downloads signed releases. No login needed |
| Backups | restic REST server, append-only, on backup machines | Records role, links to it |
| DNS | Porkbun API | The place to manage records for all of the owner's domains |
| HTTPS certificates | Let's Encrypt, using DNS checks | Gets, delivers and renews them |

Fleet runs on the central machine as its own Docker Compose app, installed by the installer in `bootstrap/`. It does not run through Dokploy, so it can be installed before Dokploy is set up and keeps working when Dokploy is broken. Pulse is deployed through Dokploy. VictoriaLogs does not run there. It runs on two separate log machines, installed by a role of the bootstrap. Dokploy itself is installed and updated by the same installer, because it cannot deploy itself.

**Key principle:** Fleet's own database defines which machines exist. Integrations only enrich them. A machine with no integrations at all must still display properly, and an integration being down must never break a page.

## 3. Tech stack

The owner chose this stack. Do not replace any part of it without asking. Versions were current in December 2026. Pin exact versions.

| Part | Choice |
|---|---|
| Language | TypeScript, strict mode, Node 22.12 or later |
| Web framework | TanStack Start (React 19), with TanStack Query |
| Components | Ant Design 6 and Ant Design Pro Components 3 |
| Layout and spacing | Tailwind CSS 4 |
| Database | SQLite in WAL mode, through `better-sqlite3` |
| Schema and queries | Drizzle ORM and Drizzle Kit migrations |
| Validation | Zod, for forms, server functions, the API, integration responses and settings |
| MCP | `@modelcontextprotocol/sdk` |
| Machine setup | Ansible (`ansible-core`), in `bootstrap/` |
| Tests | Vitest and Playwright |
| Linting | ESLint and Prettier |

Every library must be open source under a permissive licence such as MIT, Apache-2.0, BSD or ISC. Do not use libraries that keep needed features in a paid edition.

### Use what exists

Development time matters. Use a ready-made component before writing one, and keep its default look unless something is unreadable.

| Need | Use |
|---|---|
| Page shell and navigation | `ProLayout` |
| Every table, including the dashboard | `ProTable`, with its built-in search, filters, column settings and density. Use tree rows for Proxmox nodes and their VMs |
| Editing several machines at once | `EditableProTable` |
| Setup guides and wizards | `StepsForm`, or `Steps` with `ProForm` |
| Machine detail | `ProDescriptions`, `Tabs`, `Timeline` for events |
| Usage bars, states, alerts | `Progress`, `Badge`, `Tag`, `Alert`, `Result` |
| Confirming a change | `Modal` or `Popconfirm`, showing the exact change |

- **Ant Design is the only component library.** Do not add shadcn/ui, Radix, AG Grid or another. If Ant Design has nothing suitable, build a small component from its parts with Tailwind.
- **Styles.** Wrap the app in Ant Design's `StyleProvider` with `layer`, with `ConfigProvider` inside it, and declare `@layer theme, base, antd, components, utilities;` before importing Tailwind. Set colors, spacing and fonts once in Ant Design's theme, and have Tailwind read them as CSS variables. Support light and dark.
- **Server rendering.** Collect Ant Design's styles on the server, so pages do not flash unstyled.
- **Phones.** Show the dashboard as a card list on small screens instead of a wide table.

### Structure

- **Three processes:** `web` (TanStack Start), `worker` (jobs, polling, checks and Ansible) and the optional `mcp-public`. One repository holds all of it, plus the machine setup in `bootstrap/`, with shared code for the schema, validation and integrations. `web` and `worker` are separate images, because only the worker needs Ansible and SSH.
- **Jobs** are rows in SQLite, claimed by the single worker. Do not add Redis, Postgres or a message broker.
- **SQLite with two processes:** use WAL mode, a busy timeout, foreign keys on, and short transactions. Never keep a transaction open during a network call or a playbook. Only `web` runs migrations, before the worker starts, and it backs up the database first.
- **Live output:** the worker writes job output to the database, and `web` streams it to the browser with Server-Sent Events.
- **Server functions are public endpoints.** Hiding a button does not protect them. Check sign-in in global middleware for every server function, API route and stream, and validate every input with Zod. Write a test that lists all of them and fails if one accepts an unsigned request.
- **Secrets** must never reach code that runs in the browser. Keep server-only code in separate files and check the built browser files for secret names.

### What Ansible is for

Use Ansible only to change how a machine is set up. It can run again safely and preview changes with `--check --diff`, which is what "show the exact change first" uses. Some steps cannot be previewed. Say so instead of showing nothing.

Use plain OpenSSH, called with an argument list and a shared connection (`ControlMaster`), for everything that needs speed or decisions: `fleet-audit`, uptime checks, reading files, and testing the connection during lockdown.

The worker starts `ansible-playbook` as a child process, passes variables in a temporary file that only it can read, and reads results as JSON events. Include `sshpass` in the worker image for first connections that use a password.

Target footprint: `web` and `worker` together idle under 400 MB of RAM with 50 machines.

## 4. Data model

All tables have `id` (UUID), `created_at` and `updated_at`. Store timestamps in UTC and display them in the configured timezone (default `America/Chicago`).

### machine

| Field | Type | Notes |
|---|---|---|
| name | text, unique, nullable | Null only while `unassigned`. Permanent word name, such as `atlas`. Used as hostname everywhere |
| primary_role_id | FK role, nullable | Supplies the role code in the identifier |
| location_id | FK location, nullable | Supplies the location code in the identifier |
| sequence | int, nullable | Number within the same role and location, starting at 1 |
| identifier | text, unique, nullable | Such as `app01.nyc`. Built from the three fields above. See section 5 |
| kind | enum | `vps`, `dedicated` (any other physical machine, rented or at home), `proxmox_node`, `truenas`, `network_device`, `sftp`, `vm`, `lxc`, `other` |
| is_central | bool | True for the one machine Fleet runs on. At most one |
| hosting | enum | `provider` (default) or `home` |
| always_on | bool | Default true. False for machines that are often switched off |
| parent_id | FK machine, nullable | Proxmox node or TrueNAS system for a VM or LXC |
| lifecycle | enum | `unassigned`, `awaiting_ip`, `draft`, `bootstrapping`, `active`, `failed`, `retired`. `unassigned` means bought but not yet named or in use |
| provider_id | FK provider, nullable | |
| is_home_gateway | bool | The always-on home machine Fleet connects through to reach others at home |
| manage_level | enum | `record`, `monitor`, `manage`. How far the owner has let Fleet go |
| tailnet_name | text, nullable | Addresses are in `machine_address`, because a machine can have several |
| fqdn | text, nullable | |
| detected_location, detected_network | text, nullable | Raw result of the IP lookup, kept for reference |
| os, arch | text | Detected |
| virtualization | enum, nullable | `kvm`, `lxc`, `bare_metal`, `other`. Detected |
| purpose | text | One line, shown on the dashboard |
| notes | Markdown | Sanitize on render |
| accepts_new_services | bool | The owner's preference, reported to AI agents as a fact. Fleet does not filter on it. Default true for primary role `app`, false for all others and for the central machine |
| placement_notes | text, nullable | Plain-language rules an agent should read, such as "Keep free for client work" |
| product_name | text | The provider's plan name, kept exactly as written |
| price_amount | decimal | Amount paid per term, in USD. All prices are USD |
| term_months | int | Length of the paid term, such as 1, 12 or 24 |
| renewal_date | date, nullable | Often unknown at first. See section 9, Costs and renewals |
| provider_label | text, nullable | What the provider's dashboard calls it. Filled with `name` for new orders. For older machines, the owner can enter the temporary name they used, so the two can be matched. Searchable |
| console_url | text | Provider's emergency console |

#### Specs

**The owner never types in hardware specs.** Fleet detects them. The owner enters only what the machine cannot report.

Detected:

| Field | Type | Source |
|---|---|---|
| threads | int, nullable | Ansible facts, then Pulse |
| cpu_model | text, nullable | `lscpu` |
| cpu_ghz | decimal, nullable | `lscpu`. Virtual machines may not report it |
| ram_mb | int, nullable | Ansible facts, then Pulse |
| disks | JSON | `lsblk` and filesystem sizes: device, size, type, mount, RAID membership |
| disk_total_gb | int, nullable | Usable filesystem space, counted once for RAID |
| specs_source | enum | `detected`, `none` |
| specs_detected_at | datetime, nullable | |

Entered by the owner, all optional:

| Field | Type | Notes |
|---|---|---|
| network_gbps | decimal, nullable | Advertised port speed. Virtual network cards rarely report the real one |
| traffic_allowance_tb | decimal, nullable | Monthly allowance |
| traffic_unmetered | bool | When true, `traffic_allowance_tb` is null |
| traffic_reset_day | int, nullable | Null means unknown. Use calendar months until set |
| traffic_counting | enum | `unknown` (default), `in_and_out`, `out_only`, `larger_of_in_or_out` |

Detection rules:

- During bootstrap, detect specs in `preflight`, as soon as SSH works, and show them on the job page. Refresh them in `facts`.
- For machines already running, use Pulse once its agent is linked. Also offer "Detect specs", which runs a read-only Ansible fact-gathering job over the tailnet and changes nothing.
- Refresh daily and record changes as events, so a plan upgrade or lost RAM is visible.
- NVMe, SSD or HDD is reliable on physical machines only. On virtual machines, show the type as "Virtual disk".
- Until Fleet can reach a machine, its specs show as "Not detected yet".
- Detected fields are read-only in the interface.

Null means unknown and must display as "Unknown", never as 0.

Price per year is always calculated, never stored: `price_amount / term_months * 12`. Price per month is `price_amount / term_months`.

Rules:

- A machine leaves `unassigned` only once it has a name, primary role and location.
- `parent_id` may only point to a `proxmox_node` or `truenas` machine. No cycles.
- For `home` machines, provider, price, term, renewal date, console URL and traffic allowance are optional and hidden by default. They add nothing to the cost totals unless a price is entered.
- VMs and LXCs inherit `hosting` from their parent.
- Retiring keeps the record. Hard deletion is a separate, confirmed action.
- A name reserved for a cancelled order becomes available again.
- A retired machine's name must not be suggested again, and its identifier must not be reissued.

### Other tables

- **provider**: name, website, dashboard URL, notes
- **role**: name, code (three lowercase letters, unique), color, description. Seed values are in section 5
- **location**: unlocode (unique), country, code (three lowercase letters or digits), city, region, common (bool), in_use (bool). Seeded with the full UN/LOCODE list
- **traffic_period**: machine_id, period_start, period_end, bytes_in, bytes_out, complete (bool)
- **traffic_counter**: machine_id, interface, last_rx_bytes, last_tx_bytes, read_at
- **identifier_history**: machine_id, old identifier, changed_at
- **tag**: free-form name
- **machine_role**: many-to-many, for additional roles beyond the primary one
- **machine_tag**: many-to-many
- **integration_link**: machine_id, integration, external_id, match_method (`auto`, `manual`), last_seen_at. Unique on (integration, external_id)
- **snapshot**: machine_id, integration, JSON payload, fetched_at. Latest value only, overwritten on each poll
- **ssh_access**: machine_id, host, port, username, method (`password`, `fleet_key`), host_key, via_machine_id (jump host), status. Holds no secrets
- **fleet_key**: type (`ed25519`, `rsa4096`), public_key, fingerprint, created_at, retired_at. The private key is stored in an encrypted file, not in the database
- **provider_key**: provider_id, fleet_key_id, uploaded_at. Records which providers already have Fleet's key
- **expected_state**: machine_id, check_key, expected (JSON), set_by (`setup`, `owner`), reason, updated_at
- **check_result**: machine_id, check_key, status (`ok`, `changed`, `unknown`), severity, actual (JSON), first_seen_at, checked_at. Latest result per check. Changes also go to `event`
- **system_details**: machine_id, section, data (JSON), hash, first_seen_at, last_seen_at. A new row only when something changed, so older versions stay available. Sections are listed in "System details"
- **firewall_state**: machine_id, type (`ufw`, `proxmox`, `none`), active, starts_on_boot, default_in, default_out, logging, rules (JSON), docker_rules_present, checked_at
- **monitor**: name, machine_id (nullable), service_id (nullable), type (`http`, `tcp`, `ping`), target, port, expect (`up`, `closed`), expected_status (list of codes or ranges), follow_redirects, verify_tls, reach (`internet`, `tailnet`), interval_seconds, timeout_seconds, failures_before_alert, enabled, paused_until
- **monitor_location**: monitor_id, machine_id. Where the monitor is checked from
- **machine_address**: machine_id, address, family (`ipv4`, `ipv6`), scope (`public`, `tailnet`, `lan`, `private`), interface, prefix, label, is_primary, source (`detected`, `entered`), status (`active`, `missing`), first_seen_at, last_seen_at. At most one primary for each machine, family and scope. A public address belongs to only one active machine
- **sftp_endpoint**: machine_id, host, port, username, auth_method (`fleet_key`, `password`), host_key, base_path, read_only (bool), capacity_gb (nullable), capacity_source (`detected`, `entered`), watched_folders (JSON: path, label, expected_every, last_change_at)
- **domain**: name, provider, is_base, managed (bool), nameservers_ok, last_synced_at
- **dns_record**: domain_id, external_id, type, name, content, ttl, prio, owner (`fleet`, `external`), machine_id (nullable), address_mode (`primary`, `specific`), machine_address_id (nullable), group_id, reach (`internet`, `tailnet`), runs_on_machine_id (nullable), service_id (nullable), purpose, last_synced_at. When `machine_id` is set, Fleet works out `content` from that machine's address. Records with the same `group_id` were created together for one name, and are edited together
- **certificate**: names, is_wildcard, status (`pending`, `active`, `renewing`, `failed`, `retired`), issuer, serial, fingerprint, issued_at, expires_at, renew_at, last_error. The private key is in an encrypted file, not in the database
- **certificate_target**: certificate_id, machine_id, method (`dokploy`, `files`), external_id, delivered_fingerprint, delivered_at, verified_at
- **dns_change**: dns_record_id, before, after, reason, actor, changed_at, result. Used for history and undo
- **schedule**: task_key, machine_id (null for the default), enabled, interval or cron expression, window_start, window_end, updated_at. Unique on (task_key, machine_id)
- **schedule_run**: task_key, machine_id, due_at, started_at, finished_at, result, skip_reason. Kept 90 days
- **benchmark_run**: machine_id, started_at, finished_at, trigger (`schedule`, `manual`, `setup`), status (`ok`, `skipped`, `failed`), skip_reason, test_version, tool_versions, load_before, steal_percent, results (JSON), and a copy of the provider, product name, location, specs and price at that time. Kept forever, including after the machine is retired
- **disk_health**: machine_id, device, serial, model, kind, smart_ok, wear_percent, media_errors, reallocated, temperature_c, power_on_hours, error_log_count, last_self_test, checked_at. One row per disk per day
- **monitor_result**: monitor_id, from_machine_id, ok, status_code, response_ms, error, checked_at. Kept 7 days, then rolled up hourly for 1 year
- **incident**: monitor_id, started_at, ended_at, locations_failing, cause
- **update_state**: machine_id, security_count, other_count, packages (JSON: name, installed, available, is_security), restart_needed, restart_reasons, lists_refreshed_at, last_auto_run_at, last_auto_result, new_release, support_ends, checked_at
- **log_ignore_rule**: pattern, machine_id (nullable), service (nullable), note, created_at
- **service**: machine_id, source (`dokploy`, `container`, `truenas`), external_id, name, type (`application`, `compose`, `database`, `container`), project, environment, last_deploy_status, running_state, container_count, cpu_percent, ram_mb, domains, dokploy_url, last_deployed_at, last_seen_at. A cache, rebuilt from polls
- **job**: machine_id, type, status (`queued`, `running`, `succeeded`, `failed`, `cancelled`), parameters without secrets, started_at, finished_at
- **job_step**: job_id, order, key, status, output, error, started_at, finished_at
- **event**: machine_id, type, message, actor. Append-only audit trail of every change and action
- **discovered_item**: integration, external_id, payload, status (`new`, `linked`, `ignored`)

## 5. Naming

Every machine has two labels:

| Label | Example | Purpose | Changes? |
|---|---|---|---|
| Name | `atlas` | Easy to say and spell | Never |
| Identifier | `app01.nyc` | Shows what it does and where it is | Only if its primary role or location changes |

The owner already uses some labels. **Do not create records for those machines yet.** The owner types them under **Settings > Reserved names**, one per line with an optional identifier, so Fleet never gives them to a new machine. A blank identifier means unknown. The first-run setup offers this before the first machine is added. Adding an existing machine with its reserved name releases it.

### Names

- New names come from the mnemonic encoding word list, 1,626 words. See "Seed data". Never write words from memory.
- Never suggest a word that is the name of a common or in-use location, a role name, or a tool or common service name. Keep these in `data/reserved-words.txt`, starting with: `agent`, `client`, `cloud`, `command`, `control`, `data`, `delete`, `demo`, `domain`, `email`, `export`, `gate`, `import`, `input`, `local`, `mailbox`, `monitor`, `network`, `null`, `package`, `private`, `process`, `project`, `proxy`, `public`, `pulse`, `remote`, `report`, `script`, `secret`, `secure`, `service`, `status`, `store`, `switch`, `system`, `update`, `user`, `version`, `virtual`. The owner can still type one manually, and existing machines keep their names.
- The naming screen offers five random unused words, a shuffle button and a manual field.
- Validate against `^[a-z][a-z0-9-]{1,62}$`. Existing names need not appear in the word list.
- Reject names used by any machine, including retired ones. Warn if the name already exists in DNS or on the tailnet.
- The name is the hostname and is used in Tailscale, Pulse and Dokploy. This is what makes automatic matching work.

### Identifiers

- Format: `<role code><two-digit sequence>.<location code>`, validated against `^[a-z]{3}[0-9]{2}\.[a-z0-9]{3}$`.
- Numbering is separate for each role and location pair, so `app01.nyc` and `app01.lon` can both exist.
- Fleet suggests the next unused number. Allow a manual override if it is free.
- Never reissue an identifier, including those of retired machines and those in `identifier_history`.
- When a primary role or location changes, offer a new identifier and show every record that will change before applying it. Keep the old one in history.
- VMs and LXCs use the same scheme and inherit their parent's location by default.

| Role | Code | Status |
|---|---|---|
| Applications | `app` | In use |
| Proxy | `prx` | In use |
| Storage and backups | `sto` | In use |
| Logging | `log` | Proposed |
| Management | `mgt` | Proposed |
| Proxmox node | `pve` | Proposed |

Role codes are editable in Settings. **Management** is only for the central machine, which runs Fleet, Pulse and the Dokploy panel. The installer assigns it. Leave it out of the role list for every other machine.

**What each role needs.** Show this wherever a role is chosen, and on the order card, so the owner sees it before buying. Use one line under each role, and a tooltip with the rest. On phones, open it with a tap.

| Role | One line | Matters most | Matters less | Starting point |
|---|---|---|---|---|
| `app` | RAM first, then fast disk | RAM, NVMe disk, CPU speed per core | Huge disk | 4 vCPU, 8 GB RAM, 80 GB NVMe |
| `prx` | Good network, close to visitors | Location, network quality, traffic allowance, IPv4 and IPv6 | Disk, RAM | 1 vCPU, 1 GB RAM, 10 GB disk |
| `sto` | Cheap space on safe disks | Price per TB, RAID, traffic allowance, a different provider from the data it protects | CPU, disk speed | 1 vCPU, 2 GB RAM, HDD, twice the data being backed up |
| `log` | Steady writing and enough space | Disk space, unmetered or generous traffic | CPU | 1 to 2 vCPU, 2 GB RAM, 50 GB SSD |
| `mgt` | Reliable, and away from the rest | Reliability, a different provider from most machines, a web console and snapshots | Raw speed | 2 to 4 vCPU, 4 GB RAM, 60 GB disk |
| `pve` | RAM and cores to share | RAM, core count, mirrored NVMe disks, ECC memory, extra IP addresses | Location | Dedicated, 64 GB RAM, 2 matching NVMe disks |

- Keep this text with each role in the database, seeded from the table, so the owner can edit it or write it for new roles.
- After Fleet detects a machine's hardware, compare it with the starting point for its role and add a quiet note if it is well below, such as "Low RAM for an app server". Never block or raise an alert for it.
- These are starting points, not rules. Say so in the tooltip, and link to the full buying guide.

### Locations

Location codes are the last three characters of the UN/LOCODE for the city, in lowercase. For example, `US NYC` is New York and `GB LON` is London. They often match airport codes, but not always.

- All locations live in the `location` table. It is seeded once with the full UN/LOCODE list. See "Seed data". After that, Fleet uses only the database.
- 100 common hosting cities are marked `common` and shown first in the picker. Typing searches all the others.
- The owner can rename a city, mark it as common, or add a custom location if one is missing. Do not invent codes.
- Codes repeat between countries. `dal` is Dallas in the US and also places in several other countries. A code may be used by only one place at a time in Fleet, enforced by a unique index over rows where `in_use` is true. If another place already uses the code, refuse and ask for a different one.
- Once a machine uses a location, its code cannot be edited.

### Automatic location detection

When the owner enters a public IP, Fleet looks it up and preselects a location. **It is a suggestion the owner must confirm, never a silent choice.**

- Use the DB-IP City Lite database, stored locally and refreshed monthly. Lookups stay on the machine and need no API key. Its licence requires a visible attribution link.
- Match the detected country, region and city to `locations`. If the city is not listed, show what was detected and leave the field empty.
- Always show the detected city beside the field, labelled "Detected from IP".
- If the city named in the product name or chosen by the owner disagrees with the lookup, show a notice and keep the owner's choice.
- Never change the location of a saved machine because of a later lookup.
- If the database is missing or fails, the wizard still works with manual selection.

In a test on real servers, DB-IP City Lite found the right city for about 7 in 10, and some of the wrong ones were in another country. Test the disagreement notice with made-up lookup results.

### Seed data

| Data | Source |
|---|---|
| Word list | `http://web.archive.org/web/20090918202746/http://tothink.com/mnemonic/wordlist.txt` |
| Locations | `https://r2.datahub.io/cluml234f0000jt08liism230/main/raw/data/code-list.csv` |

Write one script, `pnpm seed:fetch`, that downloads both, cleans them, checks them, and saves the results in `data/`. Run it during development and commit the results. Installing or running Fleet must never download them, because either link could disappear or change.

**Word list.** Split on any whitespace, convert to lowercase, and drop anything that is not a word from the list, such as a header or comment. There must be exactly 1,626 unique words, each matching the name rule above. To check, sort them, join them with newlines, end with one newline, and take the SHA-256. It must be:

```
4aadd39271a0e7eba64292fff0e7a19b553b6a987616ccd0e3929dd6c0e8be9f
```

If it does not match, stop and ask the owner. Do not adjust the list to fit.

**Locations.** The columns are `Change,Country,Location,Name,NameWoDiacritics,Subdivision,Status,Function,Date,IATA,Coordinates,Remarks`.

- Skip rows with an empty `Location`, and rows where `Change` is `X`, which means the place was removed.
- Build `unlocode` from `Country`, a space and `Location`. If one appears twice, keep the first.
- `code` is `Location` in lowercase, `city` is `NameWoDiacritics`, and `region` is `Subdivision`.
- Expect about 116,000 places. Stop if there are fewer than 110,000.

Mark these 100 hosting cities as `common`. Where a name follows the `=`, use it instead of the one in the file. Stop if any code is missing.

```
AE DXB; AT VIE=Vienna; AU MEL; AU SYD; BG SOF; BR SAO; CA BHA; CA MTR; CA TOR; CA VAN; CH ZRH; CL SCL; CZ PRG=Prague; DE BER; DE DUS; DE FKS; DE FRA=Frankfurt; DE MUC=Munich; DE NUE=Nuremberg; DK CPH=Copenhagen; ES MAD; FI HEL=Helsinki; FR GRV; FR MRS; FR PAR; FR ROU; FR SXB; GB CVT; GB LON; GB MNC; HK HKG; IE DUB; IL TLV=Tel Aviv; IN BLR; IN BOM=Mumbai; IN MAA=Chennai; IT MIL=Milan; JP OSA; JP TYO; KR SEL; LT VNO; LU BSN; LU LUX; LV RIX; MD KIV=Chisinau; NL AMS; NL DRO; NL NAW; NL RTM; NO OSL; NO TRF; NZ AKL; PL WAW=Warsaw; PT LIS=Lisbon; RO BUH=Bucharest; SE STO; SG SIN; TR IST; TW TPE; US ATL; US BOS; US BUF; US CHI; US CLE; US CLT; US CMH; US DAL; US DEN; US DET; US EWR; US FNC; US FXX; US HIO; US HNL; US HOU; US JAX; US LAS; US LAX; US MES; US MIA; US MKC; US NYC; US PDX; US PHL; US PHX; US PIL; US PIT; US QAS; US SCZ; US SEA; US SFO; US SJC; US SLC; US STL; US TPA; US UYK; US WAS; VN HAN; VN SGN; ZA JNB
```

## 6. Bootstrap flow

### Setup guides

Fleet has full, built-in instructions for every way a machine can be added, changed, recovered or retired. The supplied `SETUP_GUIDES.md` holds the starting content: 26 guides, covering new and existing VPSs, dedicated servers, home machines, Proxmox nodes, VMs, LXC containers, TrueNAS, routers, log servers, the central machine, reinstalling, role changes, retiring and lockouts.

- "Add machine" starts with the questions in that file and opens the matching guide. The guide **is** the wizard: input fields, buttons and live job output appear inside the steps they belong to.
- **Do the work instead of explaining it.** If Fleet can do, look up or check something safely, it must not ask the owner. Each guide starts with a short "Your part".
- Every type can be rented or at home, including Proxmox, TrueNAS, routers and other devices. Do not tie type to location.
- Fill in placeholders with this machine's real values, so commands can be copied as they are. Each command has a copy button and says where to run it: "On the new server", "On your computer" or "In the provider's console".
- Mark every step as **You**, **Fleet** or **Check**. Run checks automatically and keep the next step locked until they pass. Allow an override with a typed reason, except for the lockdown checks.
- Save progress per machine, so the owner can leave and return on another device.
- Expand shared blocks in place. Never send the reader to another page mid-task.
- When a step fails, show the likely causes and fixes for that step, not only the error.
- Show secrets, such as join keys, once. Do not store them in progress records.
- Store guides as Markdown files in `guides/` with front matter: title, version, created, modified, last tested date and tested software versions. Show a notice when a guide has not been tested, or was tested on an older major version.
- All guides are also readable at any time from a **Guides** page, with search.
- Offer "Download all guides" as one Markdown file, because the lockout guide is needed most when Fleet is down.
- Where a guide and this spec disagree, stop and ask the owner.

Add a **guide_progress** table: machine_id, guide, guide_version, step, status, override_reason, completed_at.


### Connecting for the first time

The owner gives Fleet a way in, and Fleet does the rest. Support all of these:

- **Address, port, username and password.** Port defaults to 22. Include an optional sudo password, and handle servers that force a password change at first login. After the first login, install Fleet's key and erase the password.
- **Address, port, username and Fleet's public key.** Offer **Download public key** and **Copy**, in Ed25519 and RSA 4096 formats.
- **Existing SSH access.** For machines the owner can already log in to, show a ready-made `ssh-copy-id` command that adds Fleet's public key, with the address, port, username and key file filled in. Say to run it on the owner's own computer. Add an **I've run it** button that tests the login once. Never poll the login. See "Login attempts". Preselect this option for machines already in use.
- **Key before IP.** Some providers need the key uploaded before they create the server. "I haven't ordered it yet" saves a machine as `awaiting_ip`, gives the public key, and lets the owner fill in what they already know. When they add the IP, setup continues. Show waiting machines on the dashboard. Record which providers already have the key, so later orders skip that step.
- **Order card.** "I haven't ordered it yet" also settles the name first, because providers often ask for a hostname that is hard to change later. Show the hints for the chosen role at the top, then copyable values for the hostname (`<name>.example.dev`, and the short name for forms that reject dots), label, SSH key and recommended system. Always use the name, never the identifier. Reserve the name, and release it if the order is cancelled before the machine ever existed.

Fleet uses one key pair for all first connections, so the owner uploads it only once per provider. An owner who prefers can create a separate key for one machine. Provide key rotation, listing the providers that need the new key. After Tailscale is verified, remove Fleet's key from the machine's `authorized_keys`.

**Fingerprint.** Show it and let the owner continue with one click. Explain that comparing it matters most with a password. Save it, and stop if it later changes unexpectedly.

**If SSH does not work.** The provider's console is a fallback only. Never ask for it when Fleet can connect.

- If the port does not answer, check only the port, every 30 seconds for up to 10 minutes, because a new server may still be starting. Do not try to log in until it answers.
- Then say what failed: no answer, connection refused, wrong login, or a changed fingerprint. Suggest the likely fix for each.
- If it still fails, show the console fallback: the owner logs in to the console and runs the one-line join command. Fleet then continues over the tailnet, so SSH never has to be repaired.

**Login attempts.** Repeated failed logins can get Fleet's address banned by `fail2ban` or the provider, which would look like a dead server.

- Try to log in only when there is a reason to expect it to work: the owner pressed a button, or something changed.
- Offer one key and one method per attempt (`IdentitiesOnly=yes`, no fallback to a password), because each extra key counts as a failure.
- Never repeat a refused login by itself. The owner can always try again. After 2 refused logins to one address in 30 minutes, warn before the next try, and ask them to confirm. Show how many were refused, that another could get Fleet's address banned, and that many servers ban after 5. Offer **Try anyway** and **Cancel**.
- If an address that used to answer stops right after refused logins, say that Fleet may be banned. Show how to check and undo it: `sudo fail2ban-client status sshd` and `sudo fail2ban-client set sshd unbanip <Fleet's address>`.
- This applies to every login Fleet makes, including scheduled ones. If a scheduled login is refused, stop that schedule for the machine and raise an alert instead of trying again. A connection that times out may be retried, with growing gaps.

**After connecting,** detect the system, hardware, virtualization, provider (from the network owner of the IP) and location. Suggest a name, kind and identifier. The owner sees one screen: role, name, location, and a **Start** button. Everything else has a default or can be added later: product name, price, term, renewal date, console URL, port speed, traffic allowance, tags and notes. Never ask for hardware specs.

### Steps

Each step is idempotent, logged and individually retryable. A failure stops the job, and retry resumes at the failed step.

| # | Step | Detail |
|---|---|---|
| 1 | `preflight` | Reach the machine, detect its specs, check OS is supported (default: current Debian and Ubuntu LTS), check sudo |
| 2 | `dns` | Create A and AAAA records for `<name>.example.dev` from the primary public addresses, plus a CNAME from `<identifier>.example.dev` to it. Refuse to overwrite an existing record with a different value |
| 3 | `base` | Set hostname and timezone. Stop cloud-init from resetting the hostname at restart (`preserve_hostname: true`), and update `/etc/hosts`. Run a full package upgrade, restart if needed, then install the owner's standard packages: `ufw`, `fail2ban`, `tmux`, `restic`, `curl`, `wget`, `htop`, `btop`, `smartmontools`. Enable automatic security updates and time sync |
| 4 | `users` | Create the owner's user in the `sudo` group with passwordless sudo for all commands, which Fleet and Dokploy also need, and install the authorized keys. Set a strong generated password for that user, usable only at the console. Show it once as optional to save, and never wait for the owner. Fleet can set a new one at any time while it has access. Then configure `sshd`: see "SSH server" |
| 5 | `tailscale` | Install, join using a short-lived, single-use, pre-authorized, tagged auth key, enable Tailscale SSH, record both Tailscale addresses |
| 6 | `verify_tailnet` | Open a **new** connection over the tailnet as the admin user and run a sudo command |
| 7 | `firewall` | Set up UFW. See "Firewall" |
| 8 | `docker` | Add Docker's own apt repository and install Docker CE with the Buildx and Compose plugins. Set the journald log driver so container logs reach the journal |
| 9 | `pulse` | Install the Pulse unified agent with host and Docker monitoring. Use a token file, never a token on the command line. Leave remote command execution off. Test the opt-in least-privilege profile first and use it if it proves reliable |
| 10 | `logs` | Install vlagent and send the journal to both log servers over the tailnet. See "Log delivery" |
| 11 | `dokploy` | Add Dokploy's public SSH key to the user, create the server record in Dokploy using the tailnet IP and port 5822, then run its setup |
| 12 | `facts` | Collect hardware and OS facts into the inventory |
| 13 | `lockdown` | Close public SSH. Runs without asking, once its own checks pass. See below |
| 14 | `finalize` | Confirm all integrations see the machine, run every scheduled check, save the results as the expected state, set `active` |

### Standalone bootstrap

All machine setup lives in the `bootstrap/` folder of the Fleet repository. It uses nothing from the rest of the repository, so it works from a clone with no Fleet running. It includes everything the owner's earlier Ansible bootstrap did. Write new roles from this spec. The old files are not needed. Two things change on purpose: public SSH is closed instead of opening 5822 to the internet, and `fail2ban` ignores the tailnet.

**Three ways to run it, with the same roles**

| Where | How | For |
|---|---|---|
| From the owner's workstation, one command | `./bootstrap/install.sh root@<ip>` | The central machine, or with `--machine-only` any single machine without Fleet |
| From the owner's workstation, with Ansible | `ansible-playbook -i hosts.yml machine.yml` | Several machines at once without Fleet |
| From Fleet | The worker runs the copy built into its image | Everyday use |

**Rules**

- It must work with no Fleet running. Fleet passes ordinary variables and never patches the roles.
- One role per step: `base`, `user`, `sshd`, `tailscale`, `firewall`, `docker`, `pulse_agent`, `logs`, `dokploy_remote`, `dokploy_panel`, `fleet_app`, `lockdown`, `audit`. Each can run alone with a tag, and running it twice changes nothing.
- Steps with missing settings, such as log servers that do not exist yet, are skipped with a note.
- The repository is public, so it must contain no secrets, real names or addresses. Settings come from `/etc/fleet/bootstrap.yml` or variables, described in a commented example file.
- Fleet shows which version set up each machine, and when the current one has changes for it.
- Test every release on current Debian and Ubuntu LTS in GitHub Actions.

**Installing the central machine**

The owner runs it from a clone on their own workstation. The workstation needs only `git`, `ssh` and `tar`, not Ansible. The VPS needs no login for anything.

```
git clone https://github.com/<owner>/fleet.git && cd fleet
./bootstrap/install.sh root@<ip>
```

Options: `-p` for the SSH port, `--machine-only` to leave out Dokploy's panel and Fleet. SSH asks for a password if the VPS has no key yet.

The installer:

1. **On the workstation:** checks the connection, finds the owner's public SSH keys and shows them for confirmation, and warns if there are uncommitted changes. Copies only `bootstrap/`, as tracked by Git.
2. **On the VPS:** checks the system, memory, disk space, and that it is not already used for something else.
3. Asks only for what it cannot work out: machine name, location, username and domain. It suggests a name, and detects the location from the IP. Answers are saved on the VPS, so running it again does not ask twice.
4. Installs `ansible-core` in its own folder on the VPS and runs the roles there. The work continues if the connection drops. Running the same command again reconnects to it, or continues after a failure.
5. Prints a Tailscale sign-in link and waits for the owner to open it. No Tailscale keys are needed beforehand.
6. Installs the firewall, Docker, the Dokploy panel and Fleet. Downloads Fleet's images for the matching release and checks their signatures. `--build` builds them on the VPS instead, for testing changes that are not released. Generates all secrets. Allows the Tailscale account that signed in to use Fleet.
7. Publishes Fleet and the Dokploy panel on the tailnet with Tailscale Serve, on different ports. The first-run setup later gives them their own addresses.
8. **Back on the workstation:** checks from outside that neither panel answers on the public address, logs in over Tailscale if the workstation is on it, and prints Fleet's address. The rest happens in Fleet's first-run setup.

Set up the Docker firewall rules before installing Dokploy, because its panel would otherwise be public for a moment. Whoever opens a new panel first becomes its admin.

**Later, from the workstation**

| Command | What it does |
|---|---|
| `./bootstrap/install.sh --update <name>` | Updates Fleet when the button does not work, or when a release also changes the machine's own setup |
| `./bootstrap/install.sh --lockdown <name>` | Closes public SSH, then logs in over Tailscale from the workstation and confirms. If that login fails, nothing is confirmed and the VPS undoes the change after 5 minutes. No second terminal is needed |
| `./bootstrap/install.sh --restore <backup> root@<ip>` | Rebuilds Fleet on a new VPS from a backup |

### Updating Fleet

**Settings > Updates** and a small notice on the dashboard show when a new version is out. The owner reads what changed and chooses **Update Fleet**. That button is the normal way to update.

**What happens**

1. Fleet checks GitHub for releases once a day, and on demand. It never installs one by itself.
2. The button is unavailable while a job is running. Fleet stops starting new jobs and checks, and makes a backup.
3. Fleet writes the requested version number to a file. A small service on the host, `fleet-updater`, sees it and does the work, because Fleet cannot replace itself while running.
4. `fleet-updater` downloads the images, verifies them, restarts Fleet with the new version, and checks its health for 2 minutes.
5. If anything fails, it puts back the old version and the database backup, and says why.
6. The page shows progress, waits during the restart, reconnects by itself, and shows the result. Expect under a minute of downtime.

A **Go back** button returns to the previous version for 7 days. It warns that changes made since the update will be lost, because the database goes back too.

**Keeping the button safe.** Fleet has root on every machine, so a bad update would reach everything.

- Do not give the Fleet app the Docker socket, SSH access to its own host, or any other root access. `fleet-updater` runs separately as root, and accepts one thing: a version number in strict `X.Y.Z` form. It ignores anything else.
- It installs only releases from the one configured repository, whose signature proves they were built by that repository's release workflow. It uses the exact image digests from the signed release, never a tag alone. It refuses versions older than the current one, except for **Go back**.
- Compose settings come from the signed release, not from the app.
- Because of this, someone who broke into the Fleet app could at most install a real, newer release.
- If a release also changes the machine's own setup, the button installs the app and then shows the workstation command for the rest. Mark such releases clearly.
- `fleet-updater` itself is updated only from the workstation.

**Releases.** GitHub Actions tests, builds, signs and publishes a release from a version tag. Protect the main branch and version tags, pin every action to a full commit hash, give the workflow the least access it needs, and turn on secret scanning with push protection. Require a hardware key on the GitHub account. Every release needs notes in plain language that say what changed and whether anything must be done by hand.

### First-run setup

**First-run setup in Fleet.** A checklist, where each item is tested as it is entered and can be skipped and finished later: register this machine (already filled in from the installer), reserved names, Tailscale API access and rules, Porkbun, Dokploy, Pulse, the heartbeat, notifications and backups. Fleet deploys Pulse through Dokploy by itself.

**The `fleet` command** on the central machine:

| Command | What it does |
|---|---|
| `sudo fleet status` | Shows what is running, versions, last backup and problems |
| `sudo fleet setup` | Continues or changes the setup. Accepts tags for single steps |
| `sudo fleet backup` | Makes a backup now |

### SSH server

Two ways in, both only over the tailnet:

| Port | Served by | Used by |
|---|---|---|
| 22 on the Tailscale address | Tailscale SSH | The owner and Fleet |
| 5822 | The normal SSH server | Dokploy, which needs an SSH key, and a second way in if the Tailscale SSH rules are ever wrong |

- Put settings in `/etc/ssh/sshd_config.d/00-fleet.conf`: port 5822, no root login, no password login. The first value found wins, and some cloud images ship a file that turns passwords back on, so the name must sort first. Confirm the real result with `sshd -T`, not by reading files.
- On Ubuntu releases that start SSH through `ssh.socket`, reload systemd and restart the socket, then confirm the port that is actually listening.
- Listen on 22 and 5822 until lockdown, so a mistake cannot cut off the current connection. Lockdown removes 22 and blocks 5822 from the internet.
- Block 5822 with UFW instead of binding SSH to the Tailscale address, because SSH would fail to start if Tailscale were not up yet.
- `fail2ban`: one `sshd` jail on ports 22 and 5822, 5 retries, 30-minute ban. Set `ignoreip` to include `100.64.0.0/10`, so it can never ban Fleet, Dokploy or the owner. It has little to do once SSH is private, but it protects the setup period and any machine where SSH stays public.
- `SSHD_MODE` can be `tailnet` (default) or `off`. With `off`, Dokploy may not be able to connect.

### Lockdown safety

This step can lock the owner out, so:

- It must not run unless a fresh tailnet login has just worked.
- It needs nothing from the owner. Fleet proves access itself first: two separate new logins over the tailnet, sudo working, `tailscaled` set to start at boot, and the machine's Tailscale key not due to expire.
- Before changing anything, schedule an automatic rollback on the machine itself (a systemd timer, default 5 minutes) that restores the previous firewall and SSH configuration.
- On new machines, restart once after applying the changes, with the rollback still armed so that it also runs after a restart. Cancel it only when Fleet has logged in over the tailnet again. This catches a Tailscale that does not start by itself. On machines already in use, skip the restart unless the owner allows it.
- Apply the changes, reconnect over the tailnet, then cancel the timer. If the reconnect fails, let the rollback run and mark the step failed.
- Default end state: nothing answers for SSH from the internet, on 22 or 5822. The normal SSH server stays on 5822 for the tailnet only. With `SSHD_MODE=off`, stop and disable `ssh.service` and also `ssh.socket`, or SSH starts again by itself on recent Ubuntu releases.
- Install `/usr/local/sbin/fleet-restore-ssh`, which restores the saved firewall and SSH settings. It must work from the console with no network.
- On machines already in use, list every listening port and require the owner to mark each one as public, tailnet only or closed.
- Test that a container port published on `0.0.0.0` is not publicly reachable unless the machine is allowed to expose it.
- Only machines whose primary or additional roles include `app` or `prx` may expose 80 and 443 publicly. Everything else is closed by default.

### Firewall

Use UFW on Debian and Ubuntu machines.

- Defaults: deny incoming, allow outgoing, start at boot, logging low.
- Allow everything arriving on `tailscale0`, which is controlled by the Tailscale policy. Allow 80 and 443 only for `app` and `prx` roles. Allow 22 and 5822 from the internet only until lockdown. At home, also allow SSH from the home network.
- Docker bypasses UFW by default. Add rules through the `DOCKER-USER` chain, kept in UFW's `after.rules` so that they survive restarts and UFW reloads.
- Tag every rule Fleet adds with the comment `fleet`. Never remove a rule without that comment, except by the owner's choice.
- Before enabling UFW, confirm that the current connection stays allowed. Use the same automatic undo as lockdown.
- On machines already in use, save existing firewall rules first. If another firewall is active, such as firewalld or custom nftables rules, stop and show it. Never run two.
- Do not use UFW on Proxmox nodes, which have their own firewall, or on TrueNAS and network devices.

**Firewall page per machine.** Show whether UFW is on, whether it starts at boot, its default policies, every rule in plain words with its comment, and whether the Docker rules are in place. Beside it, show every listening port with its program, whether UFW allows it, and whether it answered from outside. Highlight a port that is reachable but not expected, and a rule that no program uses. For Proxmox nodes, show Proxmox's own firewall in the same layout. The dashboard has a firewall column: on, off, changed or not applicable.

The owner can add, edit and remove rules from this page. Show the exact change first, apply it with automatic undo, then update the expected state.

### Schedules

**Every recurring task has an adjustable schedule.** The times given anywhere else in this spec are only defaults. Never write one into the code. Read it from the `schedule` table, seeded with these:

| Task | Default | Per machine |
|---|---|---|
| Full setup check | Every 6 hours | Yes |
| Quick check of public SSH and UFW | Every hour | Yes |
| Kernel errors and read-only disks | Every hour | Yes |
| Hardware and filesystem health | Daily | Yes |
| Disk self-test, short | Weekly | Yes |
| Disk self-test, long | Monthly | Yes |
| Benchmark | Monthly | Yes |
| Refresh detected specs | Daily | Yes |
| Automatic security updates | Daily | Yes |
| Restart window | Off | Yes |
| Uptime monitors | Every 60 seconds | Set on each monitor |
| SFTP login check | Every 5 minutes | Yes |
| SFTP folder ages | Every hour | Yes |
| SFTP space used | Daily | Yes |
| Read DNS records | Every 15 minutes | No |
| Look for certificates to renew | Every 12 hours | No |
| Reading Pulse, Dokploy, Tailscale and VictoriaLogs | As listed in section 7 | No, set per integration |
| Backup readability check | Monthly | Yes, on backup machines |
| Fleet's own backup | Nightly | No |
| Check for new Fleet versions | Daily | No |
| Location database refresh | Monthly | No |
| Daily summary of findings | Daily at 08:00 | No |

- **Settings > Schedules** lists them all, with the last run, its result, the next run and **Run now**. A machine's page shows its own, and marks those that differ from the default, with **Reset to default**.
- Offer plain choices such as "Every 6 hours" or "Monthly, on the 1st, between 02:00 and 05:00", plus a cron expression for anything else. Show the next three run times before saving. Use the configured timezone, and handle clock changes without skipping or repeating a run.
- Spread runs across machines within the allowed window, so they do not all start together.
- Changes apply straight away, without a restart. The automatic security update time is stored on each machine, so change it there too, and show if that has not worked yet.
- If Fleet was off when a task was due, run it once when it returns, not once for every missed time.
- Any task can be turned off. For the checks of SSH, UFW and disks, and for Fleet's backup, warn first and keep a visible notice while it is off.
- Set sensible minimums, such as 30 seconds for uptime, 5 minutes for checks and one day for benchmarks, and explain why when one is reached.
- When a limit depends on a schedule, such as "data over 5 minutes old", work it out from the schedule instead of using a fixed number. Otherwise a slower schedule would raise false warnings.
- The heartbeat is the exception. Its interval must match the setting at the outside service, so say so next to the field.

### Scheduled checks

Fleet regularly checks that each machine is still set up as expected.

- **When.** Every 6 hours by default, at a slightly different time for each machine. Also after every job, after a machine comes back online, and on demand with **Check now**. Check whether SSH is public and UFW is on every hour.
- **How.** Bootstrap installs `/usr/local/sbin/fleet-audit`, which reads the state and prints JSON. It never changes anything. Fleet runs it over the tailnet. The central machine runs it from a systemd timer and writes the result to a folder that Fleet can read, because Fleet does not log in to its own machine.
- **From outside.** Also test public addresses from another machine, because a machine cannot reliably tell what the internet can reach. Fleet tests the others from the central machine, and a second machine tests the central one. Test IPv6 as well as IPv4.
- **Expected state** is saved at the end of setup, and updated whenever Fleet itself makes a change.

| Area | Checks | Severity if wrong |
|---|---|---|
| SSH | Ports 22 and 5822 closed from outside, SSH listening only on 5822, root and password login off according to `sshd -T`, no unexpected keys in any `authorized_keys`, Fleet's setup key removed | Critical |
| Firewall | UFW on and starting at boot, default deny, rules unchanged, Docker rules in place | Critical |
| Exposure | No unexpected port answers from outside, no new program listening on a public address | Critical |
| Accounts | No new users with login or sudo, no new passwordless sudo | Critical |
| Tailscale | Connected, Tailscale SSH on, correct tag, key not expiring | Warning |
| Updates | See "Updates" | See "Updates" |
| Services | `fail2ban`, Docker, Pulse agent, vlagent and journal upload running and starting at boot, journal saved to disk, clock in sync | Warning |
| Hostname | Matches the name in Fleet | Warning |
| DNS | Records exist and point to the right address | Warning |
| HTTPS | The expected certificate is served, and is not close to expiry | Warning, critical with 7 days left |
| Private services | Tailscale-only names are refused on every public address | Critical |
| Recovery | `fleet-restore-ssh` present and unchanged | Notice |

Only run the checks that apply. For example, home machines keep SSH on the home network, machines at the `monitor` level skip firewall checks unless the owner sets an expected state, Proxmox nodes check their own firewall, and TrueNAS and network devices are checked only from outside and through Pulse.

**When something changed:**

- Show what was expected, what was found, when it was first seen, and what it means in plain words.
- Offer two choices. **Fix it** reruns only the matching setup step, after showing the change. **This is expected** saves the new state with a reason.
- Never fix anything automatically. A difference may be deliberate, or a sign of a break-in that should be looked at before the evidence is overwritten. Say so for critical findings about accounts, keys and exposure.
- A check that could not run is `unknown`, never `ok`. After 24 hours of `unknown`, raise a warning.
- Send a notification for a new critical finding straight away, and one daily summary for the rest. Do not repeat an unchanged finding more than once a day. Support a generic webhook, plus ntfy and Discord formats.

A **Checks** page lists all findings across machines, worst first, with history.

### Addresses

A machine can have any number of public IPv4 and IPv6 addresses, one Tailscale IPv4 and IPv6 address, and private or home addresses.

- **Detect them** from the machine's interfaces and from Tailscale, on the "Refresh detected specs" schedule. Let the owner add ones that cannot be seen from inside, such as an address the provider translates to a private one.
- Set the scope from the address itself: `100.64.0.0/10` on `tailscale0` and `fd7a:115c:a1e0::/48` are `tailnet`, and the usual private ranges are `lan` or `private`. Ignore loopback, link-local, Docker and temporary IPv6 addresses.
- **Primary.** Each machine has one primary per family and scope. The default is the one used for outgoing traffic. The owner can change it and give addresses a label, such as "Mail" or "Client site".
- IPv6 often comes as a whole range. List only the addresses in use, and note the range.
- When an address disappears, mark it `missing`, warn if records or monitors use it, and never delete it by itself.
- Test every public address from outside in the scheduled checks, IPv4 and IPv6 separately. A firewall that covers only IPv4 is a common mistake, so check that UFW has IPv6 turned on.
- On Proxmox nodes, extra addresses often belong to VMs. Show an address on the machine that uses it, and not twice.
- The machine page lists all addresses with their label, scope, primary mark, and the names that point at each one.

### System details

Fleet keeps a full description of each machine, collected by `fleet-audit` with the "Refresh detected specs" schedule and after every job.

| Section | What is stored |
|---|---|
| System | OS name and version, kernel, architecture, virtualization, hostname, timezone, last start, support end date |
| Hardware | CPU model, sockets, cores, threads, RAM, swap, and on physical machines the maker, model, serial number and BIOS version |
| Disks | Each disk with size, model, serial number and type, partitions, RAID, LVM and ZFS or Btrfs pools |
| Filesystems | Type, mount point, options, size, space and inodes used, for each one |
| Network | Interfaces, addresses, link speed, routes and DNS servers |
| Firewall | Status, default policies and every rule, including the Docker rules |
| Open ports | Port, address, program and owner, and whether it answers from outside |
| Accounts | Users who can log in, sudo rights, and SSH key fingerprints. Never passwords, password hashes or private keys |
| Software | Installed packages with versions and sources, and versions of Docker, Tailscale and the Pulse agent |
| Services and schedules | Services that start at boot, timers and cron jobs. Hide anything that looks like a password or token in a command |
| Containers | Images with versions, ports, volumes, networks and restart policy. Names of environment variables only, never values |

- Show these on a **System** tab, with search across all machines, such as "which machines have OpenSSL 3.0.13".
- **Keep history.** Store a new version only when a section changes, ignoring values that change all the time, such as free space. Show what changed between two dates, because "what is different since last week" is often the fastest way to find a problem. Keep versions for 1 year by default.
- Proxmox nodes also store storage pools and guests. For TrueNAS and network devices, store what Pulse reports.

### Hardware and filesystem health

Benchmarks do not find failing hardware reliably, because a dying disk often runs at full speed until it stops. Fleet looks for direct evidence instead. `fleet-audit` reads it with tools the system already has.

| What | How | Severity |
|---|---|---|
| Disk failing or worn | `smartctl`: overall health, media errors, reallocated or pending sectors, NVMe critical warnings, wear at 80% | Critical if failing, warning if worn or errors are increasing |
| Disk self-test | Start a short test weekly and a long one monthly, one disk at a time | Critical if it fails |
| RAID | `/proc/mdstat` for a missing or failed disk, and the mismatch count after the monthly check | Critical if degraded, warning for mismatches |
| Filesystem errors | ext4 error counters in `/sys/fs/ext4/*/errors_count`, `btrfs device stats`, `zpool status`, and XFS corruption messages in the kernel log | Critical |
| Disk switched to read-only | `/proc/mounts` compared with `/etc/fstab` | Critical |
| Disk errors | I/O errors, timeouts and resets in the kernel log | Critical if repeated |
| Memory errors | Error counters in `/sys/devices/system/edac`, where the hardware has ECC memory, and machine check messages | Critical if uncorrected, warning if corrected errors are increasing |
| Overheating | Temperature limits and throttling messages | Warning |
| Crashes | Restarts that Fleet did not start, processes killed for lack of memory | Warning |

- Check for read-only disks and new kernel errors every hour, and the rest daily.
- Watch the change, not only the number. A disk with 8 old bad sectors is less worrying than one that gained 8 this week.
- **On a finding, tell the owner to check their backup first.** Show the disk's serial number, the evidence, and a message ready to send to the provider. Never run a repair such as `fsck` automatically, because it can make damage worse.
- Use Pulse's own disk and RAID information where it has it, and do not alert twice.
- **Say what cannot be seen.** A virtual machine cannot see its provider's disks, so show "Hardware is managed by the provider" and watch only for symptoms. Without ECC memory, memory errors are invisible. ext4 and XFS do not verify file contents, so quietly damaged data is found only by ZFS, Btrfs, or a backup check.
- For ZFS and Btrfs, warn if no scrub finished in the last 35 days. On the backup machines, `restic check --read-data-subset` monthly proves that backups are readable.

### Benchmarks

An occasional short test on each machine, to record its performance over time. The main use is deciding which providers and plans to buy again. This is separate from hardware health, which has its own checks.

| Test | How | Result |
|---|---|---|
| CPU, one thread and all threads | `openssl speed`, SHA-256 | MB per second |
| Disk, mixed random reads and writes | `fio`, half reads and half writes, at 4 KB, 64 KB, 512 KB and 1 MB, with the same settings as YABS: `--ioengine=libaio --rw=randrw --rwmixread=50 --iodepth=64 --numjobs=2 --size=2G --runtime=30 --direct=1 --group_reporting` | Operations and MB per second |
| Disk response time | `fio`, 4 KB, one request at a time, 10 seconds | Milliseconds for half and for 99% of requests |
| CPU time taken by other customers | Steal in `/proc/stat`, during the test and averaged daily | Percent |
| Network, out and in | `iperf3` with 8 streams, as in YABS, to its three standard locations: London, Singapore and New York | Mbit per second each way, and response time |

- **When.** Once after setup, then monthly at a random quiet time, or on demand. The owner can turn it off or change it per machine. Offer "Benchmark now" before and after a plan change.
- **Comparable with YABS.** The disk and network tests use the same settings as YABS (checked against version 2026-12-28), so results can be set beside those people publish. Leave out Geekbench, because it is not open source and uploads its results. The CPU figures are therefore not comparable with published YABS ones. Do not run the YABS script itself, because it downloads programs and can change without notice.
- **Network limits.** A 10-second test on a 10 Gbit port can use over 12 GB each way. Before each test, measure for 1 second and shorten it to stay within a limit per run: 10 GB or 1% of the monthly allowance, whichever is smaller. Skip it if less than 20% of the allowance is left. Off by default at home. The limit and the test locations can be changed in Settings.
- Public test servers are often busy. Try other ports, then record "unavailable", never a low speed. Raise no warnings from network results alone, because the other end may be the slow one.
- **Be a good neighbour.** About 5 minutes in total, with a 2 GB test file that is always deleted, including after a failure. Run only one machine at a time. Skip and record why if load is high, a job, update or backup is running, free disk is under 5 GB or 20%, a disk or RAID problem is open, or a RAID rebuild is running.
- Warn that some providers limit heavy use, and that some cheap plans slow down after a burst.
- Never run on TrueNAS or network devices. Off by default on Proxmox nodes, because it slows every VM.
- **Judging the results.** The baseline is the median of the first three runs. Raise a warning only when a result is over 25% worse than the baseline twice in a row, a week or more apart. After the first bad run, repeat it the next day.
- With a warning, list likely causes to check: high steal, a worn disk, a RAID rebuild, heat, or a change by the provider.
- Save the tool versions and test settings. If either changes, start a new baseline and mark it on the chart, because the numbers are no longer comparable.
- Show a chart over time on each machine's page. **Do not build a comparison page, ranking or score.** AI agents compare machines and plans from the data, through the MCP server.
- Save the provider, plan, location, specs and price with every run, so results still make sense after a plan changes or a machine is retired.

### Updates

Fleet shows which machines need updates, warns when they wait too long, and can install them.

**What it tracks.** `fleet-audit` collects these on every full check, using the system's own tools:

- Waiting updates, split into security and other, with package names and versions
- Whether a restart is needed, and which packages caused it
- When the package lists were last refreshed. If that is over 3 days ago, show the count as unreliable instead of showing zero
- Whether automatic updates last ran, and whether they worked
- Whether a newer OS release exists, and when support for the current one ends. Keep support dates in `data/os-support.json`, with their source, and warn if the file is over 6 months old
- Packages held back, and security updates that need a paid plan such as Ubuntu Pro
- Container image updates, where Pulse reports them

Proxmox nodes use the same check. Never upgrade them with anything other than Proxmox's supported command. For TrueNAS, show what Pulse reports. Fleet never updates it.

**Warnings**

| Situation | Severity |
|---|---|
| Security update waiting over 2 days with automatic updates on, because they should have been installed | Warning |
| Security update waiting over 7 days with automatic updates off | Warning |
| Security update waiting over 30 days | Critical |
| Automatic updates failing or not running for 3 days | Warning |
| Restart needed for over 7 days | Warning |
| System support ends within 90 days | Warning |
| System out of support | Critical |
| Other updates waiting | Shown, no alert |

**Automatic security updates.** On by default for every machine at the `manage` level, using the system's `unattended-upgrades`. Install only from the distribution's security sources. Leave Docker, Dokploy, Pulse and Tailscale out, because updating Docker restarts containers. Stagger the time so machines do not all update at once. The owner can turn it off per machine.

**Restarts.** Never automatic by default. The owner can set a weekly restart window per machine. Never restart two machines with the same primary role at once, and wait until one is healthy before starting the next.

**Installing from Fleet.** Buttons for **Install security updates** and **Install all updates**, for one machine or several.

- Show the packages first, and say which running services may be interrupted.
- For several machines, do one first, check its health and monitors for 10 minutes, then continue one at a time. Stop at the first problem.
- Pause uptime alerts for the machine while it updates. Afterwards, run the scheduled checks and compare the services running before and after.
- Moving to a new OS release is never done by Fleet. Show the guidance instead: set up a new machine and move the services, or upgrade by hand with a snapshot.

An **Updates** page lists all machines by urgency, with a count on the dashboard.

### Uptime monitoring

Fleet checks that sites and ports respond, from the internet and from inside the tailnet.

**Types**

- **HTTP or HTTPS:** expected status codes, such as `200`, `200-299` or `401`. Options for following redirects and for certificate errors. Warn 14 days before a certificate expires.
- **TCP port:** open, or **expected closed**. The second one alerts if a port that should be private answers.
- **Ping.**

**Reach.** Each monitor is either `internet`, using a domain or any public address, or `tailnet`, using the Tailscale name or either address. A monitor can check IPv4, IPv6 or both. When it checks both, report them separately. The same service can have one of each, which shows whether the service or its public route is broken.

**Checking from several places, with nothing installed.** The central machine always checks. The owner can also turn on **Check from here** for any machine Fleet manages, and Fleet runs the check there over its existing SSH access.

- Use only what the system already has: `curl` for HTTP, `bash` with `/dev/tcp` for ports, and `ping`. If one is missing, do not install it. Mark that type as unavailable from that machine.
- Keep one SSH connection open per machine and send one batch per minute, not one login per check. `curl` can check many addresses in one run (`--parallel` with `--config -`) and report each status code and time.
- Pass targets through standard input as strictly validated data. Never build a shell command from them.
- A machine must not check its own public address, because that does not prove the internet can reach it.
- Home machines are off by default as locations, because checking from them shows the home address to the target.
- Suggest a spread of locations far apart. Two or three per monitor is enough.

**Deciding that something is down**

- When a check fails, repeat it straight away from every chosen location.
- `down`: most locations fail, twice in a row by default. `partial`: only some fail, with a list of which. One failing location never raises a `down` alert.
- If Fleet cannot reach a checking machine, its result is `unknown` and does not count.
- If the whole machine is down, send one alert for the machine instead of one per service.
- Pause alerts during Fleet's own jobs, reinstalls and maintenance windows set by the owner.
- Send an alert when something goes down and one when it recovers, with how long it lasted, through the same notifications as the scheduled checks.

**Setting it up.** Default interval is 60 seconds, minimum 30. Suggest monitors from the domains in Dokploy and the ports that are open. Read the current status code and offer it as the expected one. Create nothing without the owner's confirmation.

**Uptime page.** Every monitor with its state, response time by location, uptime for 24 hours, 7, 30 and 90 days, certificate expiry and past incidents. Exclude `unknown` time from the percentage and show how much was excluded. Show a machine's monitors on its own page too.

**Watching Fleet itself.** When the central machine is down, all monitoring stops. Fleet sends a heartbeat every minute to an outside service, such as healthchecks.io, which alerts the owner when the heartbeats stop. This needs nothing installed anywhere and keeps Fleet private, because the connection goes out.

### Proxmox nodes

Proxmox nodes use a separate, minimal playbook: users, Tailscale, log shipping. Pulse reads the node and its guests through the Proxmox API over the tailnet. Fleet creates the read-only Proxmox account and token over SSH and adds it to Pulse, using the permissions Pulse's own setup uses. Install the Pulse agent on a node only if SMART, temperature or similar host data is wanted. This playbook must not install Docker, register with Dokploy, disable `sshd`, or alter the Proxmox firewall or cluster SSH, because Proxmox clustering depends on SSH. One exception: on rented nodes, after the owner approves it, close ports 8006 and 22 to the internet with Proxmox's own firewall, keeping cluster traffic open and using automatic undo.

Fleet reaches VMs through the node as a jump host. For LXC containers it uses `pct exec` on the node, so no login is needed. Ask before any restart of a VM or container.

### Home machines

Bare metal machines at home are full members of Fleet, with names, identifiers, specs, stats, logs and services like any other. They differ in these ways:

- **Joining.** The central machine cannot reach a home network directly. The first home machine joins with one command, run on the machine itself, using a short-lived, single-use, tagged key. If it is always on, the owner can make it the **home gateway**. Fleet then connects to every other home machine through it, with a home address and a password or Fleet's key, and installs Tailscale for the owner. Confirm that Tailscale SSH allows this forwarding. If not, use the gateway as a Tailscale subnet router for single addresses. Never store a join key in job output. Machines already on the tailnet can be picked from a list.
- **Location.** Use the UN/LOCODE code of the nearest city, like any other machine. Skip the IP lookup, which would only find the internet provider. Remember the last location chosen for a home machine and preselect it.
- **DNS.** Off by default. A public record would publish the home address, or a private one that does not work from outside. Use the Tailscale name.
- **Lockdown.** Off by default, because the router normally blocks inbound traffic, and SSH on the home network is a useful way back in. The owner can turn it on.
- **Public ports.** Never open 80 or 443. To publish a service from home, route it through a `prx` machine over the tailnet.
- **Power.** If `always_on` is false, show "Offline" in grey instead of `down` when it is unreachable, raise no warnings, and leave it out of the health counts while it is off.
- **Home Proxmox nodes** follow the Proxmox rules above. Pulse reaches their API over the tailnet.

The rest of the bootstrap is the same: users, Docker, Pulse agent, logs and Dokploy. Dokploy connects over the tailnet.

### TrueNAS

TrueNAS is an appliance, so Fleet **only reads from it after setup**. Never run Ansible on it, install packages, or register it with Dokploy.

**Setup.** To save manual work, the owner may paste a temporary admin API key. Fleet then uses TrueNAS's official API to make only these changes, shown first and approved by the owner: install the Tailscale app, create the read-only `pulse` user and its key, and add the log servers. It then deletes the temporary key from TrueNAS, forgets it, and confirms it no longer works. If this fails or the owner prefers, the guide has manual steps with the same result.

 Its primary role is normally `sto`. These steps are for TrueNAS 25.10.

- **Joining.** The Tailscale app comes from TrueNAS's own app catalog, with **Userspace** unchecked and **Host Network** checked. This lets TrueNAS itself open connections to the tailnet, which log delivery needs. Confirm that `tailscale0` appears under Network > Interfaces. 
- **Stats.** Pulse has built-in TrueNAS support through the TrueNAS API and needs no agent. It connects with a dedicated TrueNAS user in a group with the **Read-Only Administrator** privilege, using an API key owned by that user, over HTTPS with the certificate fingerprint. Test that this role can read pools, disks, apps and alerts. Fleet passes the key to Pulse and does not keep it.
- **Shown in Fleet:** CPU, RAM (with ZFS cache shown separately, so a healthy system does not look full), version, uptime, pools with capacity and state, disk health and temperature, TrueNAS alerts, replication results, and stopped services that should be running. Confirm which Pulse endpoint returns each one.
- **Services.** TrueNAS apps appear in the services list with source `truenas`, linked to TrueNAS instead of Dokploy. Its VMs appear as child machines through Discovered.
- **Health.** Add these reasons for `warning`: a pool that is degraded, a failing disk, a failed replication, or a critical TrueNAS alert. A faulted pool is shown first and in the strongest style. Use pool capacity, not the boot disk, for the disk threshold.
- **Logs.** TrueNAS 25.10 supports two remote syslog servers (System > Advanced Settings > Syslog). Point one at each log server, and turn on audit logs. VictoriaLogs accepts syslog directly through `-syslog.listenAddr.tcp`, bound to the tailnet IP, so no vlagent is needed. Use TCP, not UDP. Assume TrueNAS does not save up logs while a server is down, so each log server may have gaps the other does not. App container logs may not be included. Check both.
- **AI agents.** `accepts_new_services` is false, and pool facts are included in `get_machine`.

### Network devices

Routers, firewalls, switches and access points can be added at home or elsewhere, with kind `network_device`. Fleet never changes them.

- Check online status and response time from the home gateway, or from the central machine if it is public.
- Show full stats if Pulse has an agent for the device, such as pfSense.
- At home, test the home's public address from the central machine and list any open ports, because port forwarding and UPnP can expose machines silently. Get the address from the gateway each time, because it can change. Do not publish it or show it to AI agents.

### SFTP storage

Some storage is only an SFTP login, such as a storage box or a backup account, with no server the owner controls. Add it with kind `sftp`. It gets a name, an identifier such as `sto02.fra`, a provider, price, renewal date and notes, and appears in the inventory and costs like a machine. Bootstrap, Tailscale, firewall, updates, system details, benchmarks and DNS do not apply, so hide them.

**Adding one.** Host, port, username, folder, and either a password or Fleet's public key. Show the server's fingerprint, save it, and raise a critical alert if it changes. Suggest the location from the IP. Some providers use a port other than 22, or their own way of adding a key, so show the public key in both the OpenSSH and RFC 4716 formats.

**What Fleet checks,** from the central machine:

| Check | How |
|---|---|
| Working | Log in and list the folder. A plain port check is not enough, because the port can answer while the login fails |
| Speed of response | Time to connect and list |
| Space used and free | The `statvfs@openssh.com` extension, where the server supports it. Otherwise the owner enters the size, and Fleet adds up file sizes once a day, with a limit on time and number of files |
| Is the backup still arriving? | For each watched folder, the age of the newest file. For a restic repository, look at the newest file in its `snapshots` folder, which needs no restic password |

- Watched folders have an expected interval, such as daily. Warn when nothing new has arrived for 1.5 times as long. This catches the most common backup problem, which is that backups quietly stopped.
- Say that a new file shows only that something was saved, not that it can be restored.
- Use the storage warnings for disks: 85% full by default.
- If a login is refused, stop checking and alert, because many providers block an address after a few failures. Continue after the owner fixes it and presses **Test again**.
- Use Fleet's normal schedules: every 5 minutes for the login, hourly for folders, daily for size.

**Keep it read-only.** Fleet needs only to look. Recommend a separate read-only login where the provider offers one, because anyone who got into Fleet could otherwise delete the backups. If the login can write, show "Fleet can delete files here" on the page. Test this from the permissions reported and never by writing or deleting a file. Fleet never uploads, changes or deletes anything on these endpoints.

### Addresses of the management apps

Fleet, Pulse and the Dokploy panel each get their own Tailscale Service, so their addresses do not depend on the machine they run on:

| App | Service | Address |
|---|---|---|
| Fleet | `svc:fleet` | `https://fleet.<tailnet>.ts.net` |
| Pulse | `svc:pulse` | `https://pulse.<tailnet>.ts.net` |
| Dokploy panel | `svc:dokploy` | `https://dokploy.<tailnet>.ts.net` |

- Pulse benefits most, because the agent on every machine reports to its address. A fixed one means no agent has to change when the central machine is replaced. Always give agents the Service address.
- Tailscale provides and renews these certificates. Fleet does not manage them.
- **Order.** A Service host must have a tag, which the central machine does not have when it is first installed. The installer therefore starts with ordinary Tailscale Serve on the machine's own name. The first-run setup adds the tag, creates the Services, approves them through `autoApprovers` in the Tailscale policy, and tests each address. Install the Pulse agent on any machine only after this.
- Keep the machine's own address working for Fleet as a way back in, and show both in Settings.
- **Access.** Only the owner may open `svc:fleet` and `svc:dokploy`. Machines tagged `tag:server` may reach only `svc:pulse`, for their agents.
- **Sign-in must be tested.** Fleet relies on the identity headers that Tailscale adds, which are documented for Serve but not clearly for Services. If they are missing or can be forged through a Service, keep Fleet on the machine's own address. Never accept a request without them.
- Use Services only for these three. Everything else uses the owner's domains, as described in section 7, so there is one way to do each thing.
- On a restore to a new machine, move the Services to it and remove the old machine as their host.

### Log delivery

Logs must survive the loss of either log server. Every machine sends a full copy to two VictoriaLogs servers on two separate machines with the `log` role, preferably with different providers and locations. Neither is the central machine or a storage machine, because backups must not share a machine with apps that Dokploy deploys. The two do not know about each other, so there is no failover to manage.

- Path: container and system logs go to a persistent systemd journal, then `systemd-journal-upload` sends them to vlagent on the same machine, which sends them to both servers. Confirm this path in the installed versions.
- Give vlagent one `-remoteWrite.url` per log server. Each has its own disk buffer, so one server being down does not hold up the other.
- Set `-remoteWrite.tmpDataPath` to a persistent directory, never `/tmp`. Set `-remoteWrite.maxDiskUsagePerURL` (default 2 GB, lower on small disks). When it fills, the oldest unsent logs are dropped, so raise it if outages could be long.
- Set the journal to persistent storage with a size limit (default 1 GB).
- Give both servers the same retention: `-retentionPeriod=30d`, plus `-retention.maxDiskSpaceUsageBytes`. The VictoriaLogs default is only 7 days.
- Both servers accept logs from the tailnet only.
- Log machines are added through the normal bootstrap, then a role of the bootstrap installs VictoriaLogs on them. They also send their own logs to both servers.
- Suggested size for each: 1 to 2 vCPU, 2 GB RAM, and as much disk as retention needs. Measure a week of real logs before settling on the size.
- Fleet warns when a machine has sent no logs to a server for 15 minutes, checking each server separately.
- If a log server is rebuilt, it receives new logs only. Copy older days from the other one using VictoriaLogs partition snapshots, and document the steps.

Machines may be bootstrapped before any log server exists. With none, skip the `logs` step and show "Logs are not being collected". With one, show "Logs have only one copy". Adding a log server must need only a setting and a rerun of the `logs` step on each machine, which Fleet offers to do for all of them.

### The central machine

The machine that runs Fleet is also a machine in Fleet, with its own name, identifier, stats, costs and notes. Its primary role is `mgt`.

**Setup.** Fleet cannot bootstrap the machine it runs on, because it does not exist yet. The installer in `bootstrap/` does it, using the same roles as every other machine. See "Standalone bootstrap".

**Stats.** The central machine runs the Pulse agent like any other, so CPU, RAM, disk, traffic and containers appear in the usual way. Its logs go to both log servers, like every other machine, so the logs leading up to a crash are still readable.

**Dokploy.** Apps on the central machine belong to Dokploy's own local server, which is not in the remote server list. Map apps with no remote server to the central machine.

**Safety.**

- Fleet must not run jobs that change the central machine, except for updating itself as described in "Updating Fleet". Show the matching `sudo fleet` command to run on the machine instead, filled in and ready to copy. The only request the host accepts from the Fleet app is "install this released version". It must never run a command, script or setting supplied by the app. This prevents Fleet from cutting off or restarting itself partway through a job.
- It cannot be retired or deleted while `is_central` is true.
- Give it a "Central" badge.

**When it goes down.** Fleet, Pulse and their alerts all go down with it. A `healthy` status here only means it is up while the page loads. The outside heartbeat service in "Uptime monitoring" is the only thing that reports an outage, so it is required, not optional.

### Machines already in use (Phase 6)

Fleet starts with an empty inventory. The first machine is the central one, and the second is a brand new VPS. Existing machines are added later, one at a time, with the "already in use" guides. **There is no import from a file.**

- The first level only creates a record and changes nothing on the machine. The owner can then run selected steps one at a time. Lockdown is never preselected.
- A bought but idle machine can be saved as `unassigned` with only its provider, product name and price.
- Existing machines may run operating systems that `preflight` rejects, or that are past standard support. They must still be recorded, monitored and displayed normally. Show the unsupported OS as a note, and do not upgrade it automatically.
- The write API can create machines, so an AI agent or script with a `write` token can add several at once if the owner wants that. Tokens for this are off by default and separate from the read-only MCP.

## 7. Integrations

Each integration implements one interface, and checks every response with Zod:

```ts
interface Integration {
  key: string;
  health(): Promise<HealthResult>;
  listExternal(): Promise<ExternalItem[]>;
  fetchSnapshot(externalId: string): Promise<Snapshot | null>;
}
```

Shared rules: 10 second timeout, retry with backoff, one failure never affects another, last good snapshot stays visible with its age, and each can be disabled through configuration.

**Dokploy.** API key in the `x-api-key` header. Poll every 60 seconds with a read-only key. Bootstrap uses a separate key that can create servers.

Build the list of services per machine like this (checked against Dokploy v0.32.1; confirm in the installed version):

- `server.all` lists remote servers. `server.getServices?serverId=` lists the services on one of them, but without a status.
- `project.all` lists every service with its status, but without its server. Join the two on service ID.
- Services in `project.all` that no remote server claims are on Dokploy's own local server, which is the central machine.
- **Dokploy's status describes the last deployment, not whether the service is running.** `done` means the last deploy succeeded. Take the live state from the containers Pulse reports, and show both.
- Match services to containers by Dokploy's app name or the Compose project label. Add up CPU and RAM across a service's containers.
- Containers that match no Dokploy service are still listed, marked "Not managed by Dokploy", so nothing using resources is hidden. Leave out Dokploy's own and Traefik's containers from the main list, but count their usage.
- Fetch domains per service at most hourly.
- Responses for single services can contain environment variables and secrets. Keep only the fields in the `service` table and discard the rest. Never store, log or return the raw response.

**Pulse.** Token in the `X-API-Token` header with the `monitoring:read` scope. `GET /api/state` returns nodes, guests, containers, storage and alerts. Use it for CPU, RAM, disk and up or down status, to show active alerts, and to discover nodes, VMs and LXCs for the parent and child tree. Poll every 30 seconds.

- Charts, if shown, come from `GET /api/metrics-store/history` on demand. Do not copy history into Fleet.
- Host records also include `networkInterfaces` with cumulative `rxBytes` and `txBytes`. Use these for traffic, as described below. Confirm which endpoint returns them in the installed version.
- Creating agent tokens needs broader access than reading. Use a separate credential for bootstrap.
- A VM can be seen both through Proxmox and through its own agent. Show it once.
- Agents report to `https://pulse.<tailnet>.ts.net`. See "Addresses of the management apps".

**What counts as an error**

- **System logs:** journal severity 0 to 3 (emergency, alert, critical, error). Warnings do not count.
- **Container logs:** the level the app writes in the line, such as `"level":"error"`, `level=error`, `[ERROR]`, `FATAL` or `CRITICAL`. Read JSON fields first, then `key=value`, then a level near the start of the line. Do not match the word "error" anywhere in the text, because "0 errors" is not an error.
- **Ignore Docker's severity for containers.** Docker marks everything an app sends to its error stream as an error, and many healthy apps send all their logs there.
- **Container lines with no level** are `unclassified`. Show their count separately and never add it to the error count.
- **Group repeats.** Replace numbers, IDs, addresses and times with placeholders, and show one entry with a count, first and last time, and a sample.
- **Ignore rules.** The owner can hide a message for one service, one machine or everywhere. Always show how many entries were hidden.
- Highlight an entry that is new in the last 24 hours, because a new error matters more than a familiar one.

**Traffic usage (calculated by Fleet from Pulse data).**

- On each poll, add the change in the counters to the current `traffic_period`. If a counter goes down, the machine rebooted: count the new value from zero.
- Count each interface that carries a public address once, however many addresses it has. Exclude loopback, `tailscale0`, Docker and other virtual interfaces, or traffic is counted twice.
- Always store and show traffic in and traffic out separately, so a period can be recalculated if the counting method is set later.
- While `traffic_counting` is `unknown`, compare in plus out against the allowance, because that is the strictest method, and label it "Counting method not confirmed". Do the same for an unknown reset day.
- Start a new period on `traffic_reset_day`, using the last day of shorter months.
- Mark a period incomplete if tracking began partway through or data was missing across a reboot.
- Label the figure as an estimate. The provider's own meter is what they bill on.

**VictoriaLogs.** LogsQL over HTTP at `/select/logsql/query`. Query the first configured server and use the second if it fails. Never add the two together, because each holds a full copy. Show error counts for the last 24 hours and the latest 50 error entries per machine, using the rules below. Always set a time range and a limit. Poll counts every 5 minutes and load lines on demand.

**Tailscale.** OAuth client with the minimum scopes. Read devices, last seen and key expiry, and create auth keys. Warn if an untagged server's key will expire. Poll every 5 minutes.

**DNS (Porkbun).** Base URL `https://api.porkbun.com/api/json/v3`, with `X-API-Key` and `X-Secret-API-Key` headers. Keep it behind a small interface with `listDomains`, `list`, `create`, `edit` and `delete`, so another DNS provider could be added later.

- Find with `dns/retrieveByNameType/{domain}/{type}/{subdomain}`, create with `dns/create/{domain}`, change in place with `dns/edit/{domain}/{id}`, delete by ID with `dns/delete/{domain}/{id}`, and list a whole domain with `dns/retrieve/{domain}`. Always edit instead of deleting and creating, so there is no moment without a record. Run `dns/preflight/{domain}` before the first change to a domain. The `name` field is the subdomain only.
- Use `dryRun` for the wizard's review screen, and send an `Idempotency-Key` on every write so a retry cannot create duplicates.
- Default TTL is 600 seconds.
- Check `warnings` on every write. Porkbun accepts records even when the domain's nameservers point elsewhere, and says so only there.
- Restrict the key to the domains the owner wants Fleet to manage, to DNS permissions, and to the central machine's IP address. API access may also need enabling for the domain in Porkbun.
- Record the ID of every record Fleet creates. Records made elsewhere are `external`: show them, but never change or delete one until the owner chooses **Manage in Fleet** for it.

### Domains and DNS records

Fleet is where the owner manages DNS for all of their domains, not only the one used for machine names. The main idea: **a record points at a machine, not at an IP address.**

**Domains page.** Lists the domains the Porkbun key can see. The owner turns on **Managed** for each one. Fleet reads its records and shows the current state, and says clearly if the domain's nameservers are not Porkbun's, because changes would have no effect.

**Pointing a name at a machine**

1. The owner enters a name, such as `photos.example.com`, and picks a machine. The bare domain works too.
2. They choose where it is reachable: **Internet** or **Tailscale only**.
3. They choose the address. **Primary** is the default and follows the machine if its address changes. If the machine has several, a specific one can be picked by its label.
4. They choose **IPv4 and IPv6**, IPv4 only, or IPv6 only. Fleet creates an A record, an AAAA record, or both, and treats them as one entry. Preselect both only if the machine has both and the service answers on both. A wrong AAAA record makes a site fail for some visitors only, which is hard to notice. For IPv6 only, warn that some visitors cannot reach it.
5. Use A and AAAA records, not a CNAME to the machine's name. They also work on the bare domain, and do not reveal the machine's name.
6. If an address changes, Fleet offers to update every record that uses it, in one step.

**Tailscale only** uses the machine's Tailscale addresses, `100.x` for A and `fd7a:` for AAAA. Say that the name and address are still visible in public DNS, although other people cannot use that address. **DNS alone does not make a service private.** If the machine also accepts visitors on its public address, anyone who guesses the name can ask that address for it. Fleet must block that as described in "HTTPS". Some home routers block public names that point to private addresses. If a name works on mobile data but not at home, explain that setting. A name cannot be both internet and Tailscale only, because public DNS gives everyone the same answer. Offer to create a second name, such as `photos-ts.example.com`.

**Services at home or on private machines.** These have no public address. The owner picks the `prx` machine that visitors reach, and the machine the service runs on. The record points at the first, and both are shown. Fleet does not configure the proxy, so remind the owner to do that.

**Moving a service**

The owner edits the entry, picks another machine, and saves. The A and AAAA records change together. If the old one used a specific address, ask which address to use on the new machine. If the new machine has no IPv6, say that the AAAA record will be removed, because leaving it would send some visitors to the old machine. Before saving, Fleet checks the new machine and shows the results:

- It is healthy, and ports 80 and 443 are open.
- The service already answers there. Test this before DNS changes by asking each new address for the site by name (`curl --resolve`), IPv4 and IPv6 separately, and compare its status code with the current one.
- Dokploy has the domain set up on the new machine.
- Fleet has delivered the certificate to the new machine and confirmed that it is served there. If the owner manages HTTPS elsewhere, say that visitors could see a certificate error for a few minutes.

The owner can continue despite a warning. Fleet then changes the record, watches public DNS servers until they agree, tests the site, and reports when the move is complete. **Point back** undoes it in one step.

**Say clearly that this moves visitors, not data.** Changing DNS does not copy the service, its files or its database. Some visitors keep reaching the old machine until their DNS expires, so keep it running for at least an hour, and stop anything that writes data on the old copy before the switch.

**Other records.** The owner can also view, add, edit and delete CNAME, ALIAS, TXT, MX, SRV and CAA records. Explain what each is for. Ask for extra confirmation before changing MX records, or TXT records used for email, because a mistake stops email. Never offer to change the domain's nameservers.

**Keeping it correct**

- Every change is recorded with before and after, and can be undone.
- Read all managed domains on a schedule, every 15 minutes by default. If a record was changed outside Fleet, show both values and let the owner choose. Never overwrite it silently.
- Suggest a record when Dokploy has a domain with no DNS, or when DNS points at a different machine from the one the service runs on.
- Warn about a record that points at an address no machine in Fleet uses. It may belong to someone else now, who could run a site under the owner's name.
- A machine cannot be retired while records point at it. Offer to move them first.
- Offer to add an uptime monitor for each new name. Monitors follow the name, so they keep working after a move.
- Before saving, check for conflicts, such as a CNAME beside another record with the same name.

### HTTPS

Fleet gets every certificate itself and delivers it to the machine that needs it. This works the same way for internet and Tailscale-only names.

**Why Fleet does it.** To prove control of a name, Let's Encrypt can check a DNS record instead of visiting the site. That is the only way for private services, which it cannot reach. It also means a certificate can be ready before a service moves. Doing it centrally keeps the Porkbun key in one place. If each machine did this itself, every machine would hold a key that can change the owner's DNS.

**How it works**

1. The owner adds a name in **Domains** and leaves **HTTPS** on, which is the default.
2. Fleet asks Let's Encrypt for a certificate, adds the temporary `_acme-challenge` TXT record at Porkbun, waits until public DNS shows it, completes the check, and removes the record. Use the `acme-client` library.
3. Fleet delivers the certificate to the machine that answers for that name. For a service at home, that is the `prx` machine if it is public, or the home machine if it is Tailscale only.
4. Fleet connects to the name, checks that the new certificate is the one being served, and marks it as working.

**Delivery**

- **Dokploy machines:** use Dokploy's certificate API (`certificates.create`, `certificates.update`) with the machine's `serverId`. Dokploy writes the files and reloads Traefik without a restart. Set the domain in Dokploy to HTTPS on with certificate type `none`, so Traefik uses the delivered one.
- Dokploy's Traefik tries to get its own certificate for any HTTPS name that has none. Deliver Fleet's first, then turn on HTTPS for the domain, and confirm that Traefik makes no request of its own.
- **Other proxies,** such as Caddy or Nginx: copy the files to `/etc/fleet/certs/<name>/`, readable only by root and the proxy, and reload the proxy. The owner chooses which one from a fixed list. Never accept a custom command.
- Fleet and Dokploy's own panels keep using Tailscale's certificates for their `ts.net` addresses.

**Keeping Tailscale-only services private.** On a machine with public ports 80 and 443, the same proxy serves public and private names, so it must refuse private ones from the internet.

- Install a Traefik middleware named `fleet-tailnet-only` that allows only `100.64.0.0/10` and `fd7a:115c:a1e0::/48`, and add it to the Dokploy domain of every Tailscale-only name, for HTTP and HTTPS.
- Test it from outside: ask each public address of the machine for the private name, over IPv4 and IPv6, and expect a refusal. Do this when the name is added, after every Dokploy or Traefik update, and in the scheduled checks. Treat a failure as critical.
- Confirm that Traefik sees the visitor's real address, because Docker can hide it. If it is hidden, the rule could allow everyone or no one. In that case, do not mark the service as private. Recommend a machine without public ports instead.

**Renewal**

- Ask Let's Encrypt when to renew (ACME Renewal Information). If that is not available, renew after two thirds of the lifetime. Never use a fixed number of days, because lifetimes are getting shorter: 64 days by default from 10 February 2027, and shorter again in 2028.
- Renewing two thirds of the way through leaves about three weeks to fix a problem, so sites keep working if Fleet is down for a while. Warn after two failed attempts, and raise a critical alert with 7 days left.
- After each renewal, deliver the certificate and check what is actually being served. A renewed certificate that never reached the machine is a common cause of outages.

**Choices**

- **One certificate per name** is the default, so a stolen key affects one service. Certificates are listed in public logs, so the name becomes easy to find.
- **A wildcard certificate**, such as `*.example.com`, keeps individual names out of those logs. Suggest it for Tailscale-only names, and say that a key stolen from one machine would then work for every name it covers. A wildcard covers one level only.
- Before asking, check that any CAA record allows Let's Encrypt. Test with their staging service during development, because the real one has weekly limits.

**Moving a service.** Fleet delivers the certificate to the new machine before it changes DNS, so visitors see no certificate error. Keep it on the old machine until the move is finished, then remove it there.

**Without Fleet.** The owner can turn HTTPS off for a name to manage it elsewhere. Public names can then use Dokploy's own Let's Encrypt setup.

### Machine names in DNS

All machines use one domain, set as `BASE_DOMAIN` and written as `example.dev` in this file, whether they are VPSs or dedicated servers. The `kind` field records that difference, not the domain.

- Browsers force HTTPS on every `.dev` name. Any web page served on one needs a valid certificate, including internal panels. Plain `http://` addresses will not open in a browser. SSH and other non-browser traffic are unaffected.
- A `*.example.dev` certificate covers `atlas.example.dev` but not `app01.nyc.example.dev`, which is two levels deep. Serve web pages on the name, not the identifier.
- These records hold public IPs. For SSH and internal tools, use the Tailscale name or IP, because public SSH is closed.
- If the owner is moving from an older domain, create the new records first, update anything that uses the old names, then remove the old records. Fleet must leave any domain that is not marked as managed alone.

### Matching and discovery

- Match by exact, case-insensitive name first, then by any Tailscale address. Allow manual linking.
- Unmatched items go to a Discovered page with actions: create machine, link to existing, or ignore.
- Never create inventory records automatically.

## 8. Health status

Machines with `always_on` false follow the power rule for home machines when offline.

Compute one status per machine and always show the reasons in words:

| Status | Rule |
|---|---|
| `at risk` | Any critical finding from a scheduled check. Shown together with `down` if both apply |
| `down` | Pulse reports the machine offline and Tailscale reports offline |
| `warning` | Sources disagree, disk at or above 85%, RAM at or above 95%, traffic at or above 80% of the monthly allowance, a Dokploy app in error, key expiry within 14 days, a scheduled check finding a difference, or a monitor that is `down` or `partial` |
| `unknown` | Lifecycle is `active` and no integration is linked, or all data older than 5 minutes |
| `healthy` | None of the above |

`unassigned` and `retired` machines show their lifecycle instead of a health status, and are left out of the health counts but not the cost totals (`retired` machines are left out of both).

Evaluate in the order listed. Thresholds are configurable. Do not rely on color alone to convey status.

## 9. Screens

1. **Dashboard.** Summary strip (total, healthy, warning, at risk, down, waiting for IP, monthly cost), then a dense machine table: status, name, identifier, purpose, roles, provider, location, CPU, RAM, disk, traffic, updates waiting, app count, 24h errors, last seen. The app count opens a quick list of what is running there. Filter by role, location, hosting, tag, provider, kind and status. Search across names, identifiers, provider labels, IPs, purpose and notes. Toggle between flat list and tree. Show CPU, RAM, disk and traffic as usage against capacity, such as `3.1 / 4.8 GB`. Capacity is the detected value. An "Unassigned" filter lists machines that are paid for but idle.
   - An **Edit details** mode shows the fields the owner enters, across all machines in one table: provider, product name, price, term, renewal date, port speed, traffic allowance, purpose and tags. **Export CSV** downloads every column of the current view.
2. **Tree view.** Proxmox nodes expand to their VMs and LXCs. Standalone machines sit at the top level.
3. **Machine detail.** Header with status and reasons, detected specs with current use, traffic against the allowance, inventory fields, notes, services (name, type, project, running state, CPU, RAM, domains, link to Dokploy), recent errors, children, jobs, event history. Links to the machine in Dokploy, Pulse and the provider console, plus a copyable SSH command.
4. **Add machine.** A few questions, then the matching setup guide. 
5. **Job detail.** Live step list and output, retry and cancel.
6. **Discovered.** Unlinked items.
7. **Costs and renewals.** Totals per month and per year in USD, including how much goes to `unassigned` machines, grouped by provider, with upcoming renewals. List machines with no renewal date at the top, with a date field on each row so they can be filled in quickly. When a renewal date passes, suggest the next one by adding `term_months`, and ask the owner to confirm the machine was renewed.
8. **Services.** Every service on every machine in one searchable list, filterable by machine, project, type and state.
9. **Domains.** Domains and their records, as described in section 7. A machine's page also lists the names that point at it.
10. **Firewall.** Per machine, as described in section 6.
11. **Uptime.** As described in section 6.
12. **Updates.** As described in section 6.
13. **Checks.** Every finding from the scheduled checks, with fix and accept buttons.
14. **Guides.** All setup guides, with search and download.
15. **Settings.** Schedules, integration health with a test button, roles and codes, locations, tags, providers. Secrets display only as set or not set.

The dashboard must be usable on a phone and render in under 500 ms with 100 machines, reading only from local snapshots.

## 10. API

Expose JSON under `/api/v1`, with an OpenAPI document generated from the Zod schemas:

- `GET /machines`, `GET /machines/{name}`, `POST /machines`, `PATCH /machines/{name}`
- `{name}` accepts a name, an identifier or the UUID. `unassigned` machines have only the UUID
- `POST /machines/{name}/jobs`, `GET /jobs/{id}`, `POST /jobs/{id}/retry`
- `GET /services`, `GET /machines/{name}/services`
- `GET /checks`, `GET /machines/{name}/checks`, `POST /machines/{name}/checks/run`
- `GET /machines/{name}/firewall`
- `GET /updates`, `GET /machines/{name}/updates`
- `GET /machines/{name}/system`, `GET /machines/{name}/system/changes`, `GET /software`
- `GET /domains`, `GET /domains/{domain}/records`, `POST /domains/{domain}/records`, `PATCH /records/{id}`, `DELETE /records/{id}`, `POST /records/{id}/check-move`, `POST /records/{id}/undo`
- `GET /certificates`, `POST /certificates/{id}/renew`. Private keys are never returned
- `GET /sftp`, `GET /sftp/{name}`. Passwords are never returned
- `GET /schedules`, `PATCH /schedules/{task}`, `POST /schedules/{task}/run`
- `GET /machines/{name}/hardware`, `GET /benchmarks`, `POST /machines/{name}/benchmarks`
- `GET /monitors`, `POST /monitors`, `PATCH /monitors/{id}`, `GET /monitors/{id}/results`, `GET /incidents`
- `GET /ansible/inventory` in Ansible dynamic inventory format, grouped by role, location, kind and provider
- `GET /export` for a full JSON export without secrets
- `GET /healthz`

API clients use tokens that are stored hashed and scoped `read` or `write`.

### MCP server for AI agents

Fleet includes a read-only MCP server so an AI agent can see what is running and decide for itself where a new service should go. Fleet does no ranking, scoring or recommending. It wraps the API above, over Streamable HTTP. There are two ways to reach it: on the tailnet at `/mcp` with a `read` token, and publicly for Claude, as described in "Public MCP access".

| Tool | Returns |
|---|---|
| `list_machines` | The facts below for every machine, in one call. Filters for role, location, tag and health |
| `get_machine` | The same facts, plus services, notes and recent events |
| `get_system_details` | Any section of "System details" for one machine, now or on an earlier date, and what changed between two dates |
| `search_software` | Which machines have a package or version |
| `list_storage` | SFTP storage and storage machines, with space free and the age of the newest backup in each watched folder. Read-only |
| `list_dns_records` | Domains and records, the machine each points at, and any that are wrong or unused. Read-only |
| `list_services` | Services with machine, state and usage. Filters for machine, project, type and state |
| `find_service` | Where a named service runs, so agents do not deploy duplicates |
| `get_checks` | Current findings from the scheduled checks, for one machine or all. Read-only |
| `get_updates` | Waiting updates, restarts needed and support dates, for one machine or all. Read-only |
| `get_hardware_health` | Disk, RAID, filesystem and memory findings. Read-only |
| `get_benchmarks` | Full history for one machine or all, including retired ones, with the provider, plan, location, specs, price and test version of each run. Filters for provider, location and dates. Cannot start a run |
| `get_uptime` | Monitors, their state by location, uptime percentages and recent incidents. Read-only |
| `get_recent_errors` | Recent error lines for one machine |

**Facts returned for each machine**

- Name, identifier, kind, roles, tags, location, `hosting`, `always_on`, provider, purpose, lifecycle and health with its reasons
- Architecture, OS and virtualization
- CPU threads, with current use and the 7-day average and peak
- RAM total, with current use and the 7-day average and peak
- Disk total and free
- Traffic used this period, the allowance, and whether it is unmetered
- Total of the memory limits set in Dokploy, and how many services have no limit
- Service count, and the time of the last deployment
- Whether ports 80 and 443 are open to the public, UFW status, and the number of open findings by severity
- `accepts_new_services` and `placement_notes`
- Dokploy `serverId`, null for the local server, and whether the machine is registered in Dokploy
- How old the data is, and how many hours of history the averages and peaks cover

The averages and peaks come from Pulse's history, refreshed hourly and cached. Return plain numbers with units in the field names, such as `ram_total_mb`, and null when unknown. Return every machine that matches the filters, including unhealthy ones, and leave the judgement to the agent.

**Boundaries**

- Fleet's MCP server never deploys. The agent takes the `serverId` of the machine it chose to Dokploy's own MCP server, which can deploy but not delete services.
- Never return secrets, environment variables, tokens or console URLs.
- Service names, notes and log lines are untrusted text. Return them as data in named fields, and say so in the tool descriptions, because a log line could contain instructions aimed at the agent.
- Record every call in `event`, with the token's name.

### Public MCP access

Claude's apps connect to MCP servers from Anthropic's servers, so they cannot reach the tailnet. Publish only the MCP server, and nothing else.

**Isolation**

- Run it as its own container, `mcp-public`, separate from the Fleet app. It holds no SSH keys, no integration secrets and no database access. It can only call Fleet's API with a token limited to the public tools below.
- Give it its own Tailscale container and its own device, tagged `tag:fleet-mcp`, and publish it with Tailscale Funnel on port 443. This opens no port on the central machine. The Tailscale policy must give `tag:fleet-mcp` no access to any other device, and must allow Funnel for that tag only.
- If the container is broken into, the attacker gets what the read-only tools show, and no way to run a command.
- Every tool is read-only by construction. The API rejects any write made with this token, whatever the MCP server asks for. Mark each tool with `readOnlyHint`.

**Sign-in**

Use OAuth 2.1, because an address without sign-in would be open to anyone who finds it, and Funnel names appear in public certificate logs.

- Public on the MCP address: the MCP endpoint, the protected resource metadata, the authorization server metadata, client registration and the token endpoint. An unauthenticated request gets `401` with a `WWW-Authenticate` header that points to the resource metadata.
- **Private on the tailnet: the approval page.** Only the owner's browser opens it, so `authorization_endpoint` points to Fleet's private address, where Tailscale already identifies the owner. Nobody outside the tailnet can approve a connection. Test this with Claude on the web and on a phone. The device must be on Tailscale while connecting, and not afterwards.
- Support Client ID Metadata Documents, with Dynamic Client Registration as the fallback, and require PKCE with S256. Accept only `https://claude.ai/api/mcp/auth_callback`, plus local callbacks on any port for Claude Code. Show the callback's host on the approval page.
- Access tokens last 1 hour. Refresh tokens rotate and expire after 30 days without use. Store only hashes.
- Accept requests only from Anthropic's published address range (`160.79.104.0/21` when this was written; check it) if the visitor's address can be read reliably through Funnel. Claude Code connects from the owner's own computer, so it uses the tailnet address instead. Treat this as an extra layer, not as the protection.
- Limit the request rate and response size.

**What it shows.** Someone who got in would have a map of the servers and their weak points, so the public version shares less:

| Shared | Not shared by default |
|---|---|
| Names, identifiers, roles, locations, providers, health | IP addresses and tailnet names |
| OS name, version, architecture and hardware size | Other system details: packages, accounts, ports, serial numbers |
| CPU, RAM, disk and traffic use | Firewall rules and open ports |
| Services, domains and their state | User accounts, key fingerprints and package versions |
| Uptime and incidents | Log lines |
| Number of findings and waiting updates, by severity | Details of security findings |
| `accepts_new_services`, `placement_notes`, Dokploy `serverId` | Notes, costs, and anything about the home address |

The owner can turn on each hidden group in Settings, with a short explanation of the risk. With costs off, benchmark results leave out the price and say so. Secrets are never available.

**Control.** Settings shows each connection, when it was approved and last used, and recent calls, with **Disconnect** for one or all, and a switch that turns off public access completely. Notify the owner about each new connection. Public access is off until the owner turns it on.

## 11. Security

- Fleet can control every machine, so the app must only be reachable over the tailnet. Publish it only through Tailscale, as described in "Addresses of the management apps", and bind the app to localhost.
- **Sign-in is Tailscale only.** There is no separate password. Use the Tailscale Serve identity headers with an allowlist of logins, and reject devices with tags, because they have no user.
- Accept those headers only from the Serve proxy. Bind Fleet to localhost, and give its containers their own Docker network that no other app joins. Otherwise another container could reach Fleet directly and claim to be the owner. Test this from a container on Dokploy's network.
- Because sign-in depends on Tailscale, the owner's Tailscale account needs two-factor sign-in, preferably with a hardware key. Remind the owner to remove lost devices from Tailscale at once.
- The only public part of Fleet is the separate MCP server in section 10.
- CSRF protection on every state-changing request.
- Integration secrets come from environment variables or mounted secret files. Never store them in the database.
- Fleet's own SSH private keys must be encrypted at rest with a key that is not in the same backup.
- Certificate private keys follow the same rule. Dokploy also stores its own copies, so its backups need the same care.
- One-time bootstrap passwords must be encrypted while queued, erased when the job ends, and never logged.
- Redact secrets from job output. Use `no_log` in Ansible, and write a test that checks known secret values never appear in stored output.
- Pass user input to Ansible as structured variables. Never build shell commands from it.
- Verify SSH host keys. Never disable host key checking globally.
- Use separate credentials per integration with the least access that works.

## 12. Operations

- Run on the private central machine (planned size: 2 to 4 vCPU, 4 GB RAM or more, about 60 to 80 GB disk), not on a public proxy machine.
- Fleet runs from `/opt/fleet/compose.yaml`, managed by the installer. Every other app on the machine is deployed through Dokploy. Keep every Compose file in Git so the machine can be rebuilt without the panel.
- Fleet's containers reach other machines over the tailnet through the host. Set their DNS to Tailscale's resolver (`100.100.100.100`) or use tailnet IPs, and test this in the installer.
- Bind published ports to localhost or the tailnet IP, never `0.0.0.0`. Block Dokploy's panel (3000) and Traefik (80 and 443) from the public internet, preferably at the provider's firewall.
- Set a memory limit on the Pulse container (default 2 GB). Before rolling its agent out, compare its CPU and RAM readings with `htop` on one VPS and record the agent's own memory use.
- Back up Dokploy's own database and Pulse's data directory off the machine.
- Nightly SQLite backup using `better-sqlite3`'s online backup, never a plain file copy, 14 days retained, written to a path that restic picks up. Document and test the restore.
- Fleet itself is not replicated. It runs on one machine and is recovered from backup.
- Fleet sends a heartbeat to an outside service, as described in "Uptime monitoring". Fleet cannot report its own outage. Skip the heartbeat if the worker or database is not working, so a half-broken Fleet also raises an alert.
- The central machine has no Git access and no deploy key.
- Fleet's own repository must not live on a server that Fleet or Dokploy manages, so that a rebuild never depends on what was lost.
- Structured JSON logs to stdout.
- Provide `.env.example`, `README.md`, `compose.yaml` and a `pnpm dev` command that runs with fake integrations and seeded data.

## 13. Phases and acceptance criteria

Two machines are needed to start: the central machine, and a brand new VPS for testing. Phase 4 adds two log machines. Until Phase 6, Fleet must not connect to, change or create DNS records for any existing machine. An idle machine that the owner has wiped and chosen to reuse counts as new. Home machines may be added whenever the owner chooses.

**Phase 0: Central machine and compatibility test.** Create `bootstrap/` with its roles and installer, then set up the central machine with it. The `fleet_app` role installs a placeholder page until Phase 1. Keep public SSH open until lockdown has been tested on the new VPS. Then use the new VPS to test Dokploy managing a remote server through its tailnet address on port 5822 with an SSH key, while Tailscale SSH serves port 22 and both are closed to the internet. Do this by hand and write down each command. The VPS is disposable, so if you are locked out, reinstall it.
- *Done when:* a new VPS becomes the central machine with one command from the workstation and under 10 questions, a second run changes nothing, a dropped connection does not stop it, no panel ever answers from the internet, and the same roles set up another machine from a laptop with no Fleet running.
- *Done when:* a test page published as a Tailscale Service receives the owner's identity headers, a forged header sent by the browser is removed, and a tagged machine gets no identity. Record the result in `DECISIONS.md`, because it decides which address Fleet uses.
- *Done when:* Dokploy completes server setup and deploys a test app over port 5822, and neither 22 nor 5822 answers from the internet.
- Then reinstall the VPS from the provider's panel, so Phase 2 starts from a clean machine.

**Phase 1: Core inventory.** Central machine registration, releases and the update button, data model, naming, reserved labels, locations with IP lookup, basic dashboard, detail page, authentication, backups.
- *Also done when:* every role shows its hints in the role picker and on the order card, on a computer and a phone.
- *Done when:* the **Update Fleet** button installs a new release and reconnects, a release that fails to start is undone with its data intact, an unsigned or altered image is refused, and anything other than a version number in the request file is ignored.
- *Done when:* starting from an empty database, the owner can complete the first-run setup and register the central machine, then add the new VPS by entering its IP, confirm the suggested location, choose a name and get the right identifier. No reserved name or identifier is ever suggested.

**Phase 2: Bootstrap.** Job engine, wizard, all playbooks, spec detection, Porkbun DNS, lockdown with rollback. Test the lockdown rollback before trusting it, then lock down the central machine.
- The installation, first-run setup, new VPS and lockout guides are finished in this phase. Each other guide is finished in the phase that adds its feature, and all by Phase 6.
- *Done when:* a new VPS goes from connection details to locked down without the owner opening the provider's console, and a VPS with SSH blocked can still be added through the console fallback.
- *Done when:* the owner can follow the new VPS guide from start to finish without outside help, and the freshly reinstalled VPS reaches `active` after the owner confirms the review screen, with its specs detected and none typed by hand. Re-running the job changes nothing, public port 22 is closed, and a forced failure during lockdown restores access automatically.
- A home machine, or a VM standing in for one, joins with the shown command and completes the remaining steps without a public IP.
- Steps whose service is not set up yet (Pulse, VictoriaLogs or Dokploy) are skipped with a clear note and can be run later. They must not fail the job.

**Phase 2b: Domains and DNS.** The Domains page, as described in section 7. The Dokploy checks are added in Phase 4.
- *Done when:* a machine with two IPv4 addresses, IPv6 and Tailscale shows all of them with the right scope; names can use its primary address, a specific one, or its Tailscale addresses, over IPv4 and IPv6; moving a name changes both records together;
- *Also done when:* the owner can point a new name at a machine and open it; move it to a second machine by changing one field, with a clear warning if the service does not answer there yet; undo that in one step; a record changed directly at Porkbun is noticed and not overwritten; and records that Fleet does not manage are never changed.

**Phase 3: Monitoring.** Adjustable schedules, scheduled checks, the firewall page, notifications, home machines, Pulse, Tailscale, matching, discovery, health status, traffic tracking, tree view.
- *Done when:* live CPU, RAM, disk and traffic for the central machine and the new VPS show against detected capacity and its traffic allowance, and stopping any one integration leaves every page working with stale data labelled.
- *Also done when:* on a test machine, turning off UFW, starting SSH, adding a user, adding an SSH key and publishing a container port are each found by the next check, with the right severity and one notification. **Fix it** restores each one, and **This is expected** stops it being reported.
- *Also done when:* every section of "System details" is filled for a test machine, adding a user and a firewall rule shows up as a change with its date, and no secret appears in stored containers, services or cron jobs.
- *Also done when:* changing a schedule takes effect without a restart, a machine's own schedule wins over the default, and a slower schedule raises no false "old data" warnings.
- *Also done when:* a test machine with an old package shows the waiting security update, automatic updates install it, a needed restart is reported and not performed, and an unsupported system is flagged.
- The owner's TrueNAS system appears with its pools, disks and apps, and Fleet has changed nothing on it beyond the approved setup steps.

**Phase 3a: Hardware and filesystem health.** As described in section 6.
- *Done when:* on a test machine, a disk image with errors, a RAID array with a removed disk, and a read-only mount are each reported as critical; and a VPS says that its hardware is managed by the provider.

**Phase 3b: Uptime monitoring.** As described in section 6. The heartbeat to an outside service comes first.
- *Done when:* stopping a test service raises one alert within three minutes and one on recovery; a site returning 500 is reported as down; blocking one checking location shows `partial` or `unknown`, not `down`; opening a port marked "expected closed" raises an alert; no package was installed on any machine; and stopping Fleet triggers the outside heartbeat alert.

**Phase 3c: SFTP storage.** As described in section 6.
- *Done when:* the owner can add an SFTP account with a password or a key; a changed fingerprint, a failed login, a nearly full account and a watched folder with no new files each raise the right alert; its cost is included in the totals; and Fleet has written nothing to it.

**Phase 3d: Benchmarks.** As described in section 6.
- *Done when:* disk results are close to those of a YABS run on the same idle machine; the network test stays within its traffic limit; `iperf3` and `fio` are not running afterwards; a benchmark leaves no file behind, even when it is stopped halfway; it skips a busy machine with a reason; one slow run raises no warning but two do; and results from a retired machine can still be read with its plan and price.

**Phase 4: Apps and logs.** Dokploy status and VictoriaLogs errors.
- *Also done when:* a healthy app that logs to the error stream shows zero errors, an app logging `level=error` to the normal stream is counted, and repeated messages appear once with a count.
- *Done when:* the detail page lists the services on a machine with their live state and recent errors, stopping a container by hand shows it as stopped even though Dokploy still says `done`, and a container started outside Dokploy is listed as not managed by it. Both log machines are set up in this phase. Stopping either one for 30 minutes loses no logs: the other keeps receiving, and the stopped one catches up after it restarts.

**Phase 4b: HTTPS.** As described in section 7. Until then, public names use Dokploy's own certificates, and Tailscale-only names cannot be marked as private on a machine with public ports.
- *Done when:* a public name and a Tailscale-only name both open over HTTPS with no browser warning; the private one is refused on the machine's public IPv4 and IPv6 addresses; no machine holds a Porkbun key; a forced renewal reaches the machine and is served without a restart; and moving a service shows no certificate error at any point.

**Phase 5: AI access.** The MCP server on the tailnet first, then public access for Claude, as described in section 10.
- *Done when:* one `list_machines` call gives an agent everything it needs to choose a machine for a new service, and the numbers match Pulse and Dokploy. The agent can also answer "is Uptime Kuma already running somewhere?"; and "which machines are low on disk?" No tool can change anything.
- *Also done when:* Claude connects as a custom connector and answers a question with public data; a request without a token gets `401`; the approval page does not open from a device outside the tailnet; the `mcp-public` container cannot reach any other machine or the database; a write attempt with its token fails; no hidden field appears in any response; and **Disconnect** stops access at once.

**Phase 6: Existing machines.** Only when the owner asks for it. The "already in use" guides, editing details in one table, CSV export, costs and renewals.
- *Done when:* the owner can add an existing machine at each of the three levels without interrupting what runs on it, save an idle machine as `unassigned`, add Proxmox children, see the correct yearly cost, and find any machine by name, identifier, role, tag or IP.

### Testing

- Unit tests for joining Dokploy services to containers, location matching and disagreement notices, traffic counter resets and period changes, names, identifiers, numbering, matching, health rules, cost normalization and parent validation.
- Integration clients tested against recorded responses.
- Component and page tests with Playwright, including phone size. Unit tests with Vitest.
- Roles tested with Molecule where practical. Tailscale, firewall and lockdown need a real disposable VM.

## 14. Assumptions to confirm

| Question | Default used |
|---|---|
| Base domain | Asked by the installer, stored as `BASE_DOMAIN` |
| Default username and SSH public keys | Asked by the installer, then kept in Fleet's Settings |
| Where the code lives | A public GitHub repository |
| Where Fleet's images come from | Built and signed by GitHub Actions, stored in GitHub Container Registry |
| Workstation | macOS or Linux. Windows is not supported, on the workstation or as a managed machine |
| Supported operating systems | Debian and Ubuntu LTS |
| Are Dokploy, Pulse and VictoriaLogs already running? | No. The installer sets up Dokploy. Fleet deploys Pulse through it in the first-run setup, and VictoriaLogs in Phase 4 |
| Which machines are in Fleet at first | The central machine, then the new VPS. Existing machines wait for Phase 6 |
| Location code for home machines | Nearest city's UN/LOCODE. The owner picks the city in the wizard |
| TrueNAS version | 25.10 |
| Public MCP access | Off until the owner turns it on, then through Tailscale Funnel |
| Outside heartbeat service | healthchecks.io. The owner creates the account |
| Automatic security updates | On for managed machines, without automatic restarts |
| SSH port for the normal SSH server | 5822, tailnet only |
| How often recurring tasks run | The defaults in "Schedules". All can be changed in Fleet |
| Where to send notifications | Webhook, ntfy or Discord. The owner chooses |
| Default for `accepts_new_services` | True only for machines with primary role `app` |
| Renewal dates | Left blank. The owner will fill them in from the Costs and renewals screen |
| How each provider counts traffic, and its reset day | Unknown. Compare in plus out by calendar month until the owner confirms |
| DNS names | Both `atlas.example.dev` and `app01.nyc.example.dev` resolve |
| Role codes not yet in use | `log`, `mgt`, `pve` |
| Tailscale login allowed to use Fleet | The account that signs in during installation |

## Changelog

- **2.20.0** (2026-12-29 04:53 CST): Fleet, Pulse and the Dokploy panel now get their own addresses through Tailscale Services, so they stay the same if the central machine is replaced.
- **2.19.1** (2026-12-29 04:43 CST): Fleet warns and asks for confirmation after repeated refused logins, instead of blocking the owner.
- **2.19.0** (2026-12-29 04:42 CST): Limited login attempts, so Fleet cannot get itself banned by `fail2ban` or a provider.
- **2.18.0** (2026-12-29 04:41 CST): Removed Windows support.
- **2.17.0** (2026-12-29 04:36 CST): Renamed the monitoring role to management (`mgt`). It belongs only to the central machine.
- **2.16.0** (2026-12-29 04:34 CST): Added hints on which specs matter for each role, shown when choosing a role and before ordering.
- **2.15.0** (2026-12-29 04:33 CST): Added SFTP storage as a kind of entry, with checks for login, space and whether backups are still arriving. Logging is a separate role again.
- **2.14.0** (2026-12-29 04:31 CST): Removed the processing role, which is covered by applications, and merged logging into storage.
- **2.13.0** (2026-12-29 04:21 CST): Fleet now gets, delivers and renews HTTPS certificates for public and Tailscale-only names, using DNS checks. Fixed a gap where a Tailscale-only service could still be reached through a machine's public address.
- **2.12.0** (2026-12-29 04:18 CST): Machines can now have several public, private and Tailscale addresses, over IPv4 and IPv6. DNS entries can use any of them, and move as one.
- **2.11.0** (2026-12-29 04:18 CST): Fleet now manages DNS records for all of the owner's domains. Records point at machines, so moving a service to another machine means changing one field.
- **2.10.0** (2026-12-29 04:15 CST): Removed the spreadsheet import. Existing machines are added with the setup guides.
- **2.9.0** (2026-12-29 04:11 CST): Added network speed to benchmarks and matched the disk and network settings to YABS. Added full system details for each machine, with history.
- **2.8.0** (2026-12-29 04:07 CST): Every recurring task now has an adjustable schedule, with defaults and per-machine settings in one place.
- **2.7.0** (2026-12-29 04:05 CST): Benchmarks now keep their provider, plan and price, including for retired machines, and are compared by AI agents through the MCP server instead of in Fleet. Split from hardware health in the build order.
- **2.6.0** (2026-12-29 04:04 CST): Added hardware and filesystem health checks, and scheduled benchmarks with results over time.
- **2.5.0** (2026-12-29 03:34 CST): The word list and locations now come from their original sources, with rules for cleaning and checking them. No data files need to be supplied.
- **2.4.0** (2026-12-29 03:29 CST): The repository no longer refers to any private files. Reserved names and existing machines are entered or uploaded in Fleet.
- **2.3.0** (2026-12-29 03:28 CST): Prepared for a public repository. Added a button for updating Fleet from signed releases. Earlier versions were private drafts.
