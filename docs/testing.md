# Fleet: Testing

| | |
|---|---|
| Version | 0.139.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2027-01-02 10:06 CST |

## The web app

`pnpm install`, and once `pnpm test:e2e:install`, which puts a browser into `node_modules`.

| Command | Checks |
|---|---|
| `pnpm lint`, `pnpm typecheck` | oxlint (type-aware, rules in `.oxlintrc.json`), Prettier, TypeScript 7 |
| `pnpm test` | Everything in `tests/unit` and `tests/integration`. Builds Fleet first |
| `pnpm exec vitest run --project unit` | Only the unit tests, without a build |
| `pnpm test:e2e` | Builds Fleet and opens it with sample data in Chromium: computer and phone, light and dark |
| `pnpm build` | Also searches the browser files for server-only text |

- `tests/integration/everyEntrance.test.ts` finds routes in `src/routeTree.gen.ts` and server functions in the built server,
  so new ones are covered by themselves. It was checked by removing the sign-in: every request then failed the test.
- **Do not check only for a word in the HTML.** The data for the browser is in the page too, so the word is there even
  when the server failed to render. Look for an element, or turn scripts off as the browser test does.
- `pnpm dev` loads packages differently from the build and can break alone. It has its own test, whose limits are long because every processor can be busy: with 96 busy programs on 32 processors the first page took 50 seconds in place of 8.
- Browser tests import `test` from `tests/end-to-end/helpers.ts`. It fails a test when the browser logs an error. A test that causes refused answers
  on purpose names them with `test.use({ expectedStatuses: [403] })`.
  `startOwnFleet` gives a test an empty Fleet of its own, with the first roles and locations, and with `installer: true` also
  what the installer passes on.
- A test that chooses a day on the System tab counts from the day that Fleet shows, never from `toISOString()`. The System tab
  cuts days in the timezone of Fleet, and in the evening in America the day in UTC is already the next one.
- A test that leaves the page of a job after its end waits for that end, not for a step that says Done. A step can say so a moment before.
- Pick from a list of Ant Design with `pick`. While a list opens it takes no clicks, and Playwright then scrolls the page to try again. The list
  jumps to the other side of its field, sometimes between the press and the release of the button, and nothing is picked.
- **A limit in seconds** needs several measurements, of which the fastest counts, as in "opens quickly with 50 machines". One
  measurement mostly tells how busy the computer is.
- To see whether a test is stable, repeat it on a busy computer: `stress-ng --cpu 32` beside `pnpm test:e2e --repeat-each=30 --workers=16 -g '<title>'`.
- When a browser job fails in CI, its run has an artifact such as `browser-phone-dark-1` for 7 days, with a screenshot and the text of the page
  (`error-context.md`, and `page.yaml` when the test had a Fleet of its own) for each failed test. The last number is the attempt. **Everyone who is signed in to GitHub can download it**, so tests use example data only. Traces and videos are
  off in `playwright.config.ts`. Hidden files are left out, and with them the database in `test-results/.data`.
- Open pages there with `openPage`. It waits for the scripts of the page. A click before that is lost.
- The entries of the menu move while Settings opens. A pointer on one of them stays behind and can come to lie on another, whose page is then loaded in
  advance. A test that needs a page to be missing waits until the menu stands still: `openSettings` in `restart.spec.ts`.
- `ERR_NETWORK_CHANGED` in a browser test means that a network interface of this computer changed, such as when Docker
  makes a network. Run the test again.
- `SCREENSHOT_DIRECTORY=<folder> pnpm test:e2e` saves a picture of every screen, in both sizes and color schemes. Look at
  them after a change of layout.
- `FLEET_TEST_PORT=4273 pnpm test:e2e` uses another port than 4173, for two checkouts at the same time.
- In `.github/workflows/ci.yml` the job `browser` runs once for each of the four projects (`pnpm test:e2e --project "phone, dark"`), because all four in a row take longer than the limit of 30 minutes on a runner. A new project in `playwright.config.ts` has to be added to that list.
- The browser tests build with `NODE_ENV=production`. With `test`, Ant Design gives every element the same id.
- The suggested location in the browser tests comes from `writeExampleLookups`. See "Location lookups in tests".
- Tests use a database in a temporary folder with the real migrations: `tests/testDatabase.ts`.

### What each process can reach

Code of the worker that reads a variable which only `web` has fails on a real machine and nowhere else. These find it:

- **Every file of unit tests has a temporary folder of its own** (`TMPDIR`, set in `tests/unitEnvironment.ts` and removed at the end), so a test can look at what the worker leaves there while other files or other runs work.
- **Every unit test has exactly the variables of the container `web`,** from `compose.yaml` and the image (`tests/unitEnvironment.ts`, `tests/containerEnvironment.ts`). When code
  in `src/worker/` is among the callers, `getWebSettings` gets those of the container `worker` instead, and fails like there. Only what the installer always sets has a value.
  **Never set a variable in a test to make other code work.** A test sets only what it is about.
- It looks at the callers, so it does not see a function in `src/server/` that a test calls itself. `tests/integration/containers.test.ts` does: the build of the worker must not contain
  `getWebSettings` or a setting of `web`, and the build of `web` must not use `node:child_process` or read a setting of the worker. A build has only what something in it can reach.
- The same file starts the built worker with the variables of its container, in a folder with only the files of its image. It asks for every scheduled task and queues a job of every type. None
  may miss a setting or a file. The machines there refuse every connection, so what comes after a login is covered only by the search in the build, which finds no missing files. Several jobs end
  before their login, because nobody has confirmed or entered what they need.
- **A program that the image lacks is not found by these tests,** because this computer may have it. Add it to `docker/worker.Dockerfile`.
- **Give a machine in a test of the worker a reading,** with `addTailscaleReading`. Without one `readMonitoring` skips most of its work.

### Tests of the machine screens

| File | Covers |
|---|---|
| `tests/unit/sharedText.test.ts` | `listChanges`, `machineDetailsSchema` (what it refuses), the search and filters. Has a complete `MachineDetails` that needs every new field |
| `tests/unit/machines.test.ts` | Adding, saving (`updateMachine`, under "changes"), role and location, addresses, against a real database |
| `tests/unit/machineRules.test.ts` | What each kind has at each place: what is asked, refused and hidden, changes of kind, the home gateway, and what is never set up |
| `tests/unit/schema.test.ts`, `migrate.test.ts` | The rules in the database. Fails when the schema has a change without a migration |
| `tests/unit/detection.test.ts` | From the output of `fleet-audit` to specs, addresses, events and reverse names, against a real database |
| `tests/unit/systemDetails.test.ts` | The versions of the system details: changes, answers with gaps, restarts of Docker, two answers at once, old versions, limits, the search. `tests/systemAudit.ts` puts both samples together into one audit |
| `tests/end-to-end/system.spec.ts` | The System tab, also with HTML and very long names from a machine |
| `tests/unit/describeStorage.test.ts` | What the Disks tab says about each recorded machine |
| `tests/end-to-end/disks.spec.ts` | The Disks tab with those machines, and with nothing detected |
| `tests/end-to-end/machine.spec.ts` | What was detected, and the groups of addresses. Edits fields in place: text, choice, switch, lists, numbers and a date, by keyboard and by click, a refused value, the question, emptied fields, two open fields, a change from elsewhere, the event after it, the hidden fields of a machine at home |
| `tests/end-to-end/addMachine.spec.ts` | Adding a server at home, a network device and SFTP storage, and what their pages leave out. A rented server and an order are in `roles.spec.ts` |
| `tests/unit/changeHosting.test.ts`, `tests/end-to-end/changeHosting.spec.ts` | Correcting whether a machine is rented or at home, and every reason against it. That the page offers exactly the kinds that the server accepts. The warning about a private address that two machines have |
| `tests/end-to-end/dashboard.spec.ts` | Table and cards, search, filters, columns, the menu of a phone, monitored machines and old data, and that 100 machines with 1000 services take under 500 ms |
| `tests/end-to-end/services.spec.ts` | The page Services with its search and filters, a name that must not become a link, the list of apps on the dashboard, and the tab of a machine |
| `tests/end-to-end/discovered.spec.ts` | Linking, ignoring and adding devices, a Tailscale that cannot be read, no alert for services without an access, Settings > Health limits |
| `tests/unit/pageReferences.test.ts`, `tests/end-to-end/pageLinks.spec.ts` | That a text which names a page links to it, and that no text in `src` names a page without a route. In the browser: the note of a task, an alert, a problem of a machine, a job and a message |
| `tests/end-to-end/reload.spec.ts` | That nothing moves or changes color during a reload: it looks at every picture of a slowed browser, and compares a page without scripts to the finished one. Add an element to `watchedOnComputer` and `watchedOnPhone` when a page gets a new part. Why it can fail: "The first picture is the last one" in `docs/architecture.md` |
| `tests/end-to-end/restart.spec.ts` | A page that is open while Fleet restarts, and while another build takes its place. It makes that build itself, from a copy of `src/` with two server functions renamed and every component changed, so it runs in one project only |
| `tests/integration/everyEntrance.test.ts` | Sign-in and a validator for every server function, by itself |

**Only for a phone, or different there:** every browser test runs in four projects (`playwright.config.ts`): computer
and phone, each light and dark. A test takes `{ project }` as its second argument and asks `isPhone(project.name)` from
`helpers.ts`:

- To look in the right place, choose the locator: `page.getByRole('list', { name: 'Machines' })` holds the cards,
  `.ant-table` the table. Both are always in the page, so a text is found twice. Search inside the one that is shown, or
  add `.locator('visible=true')`.
- To leave the others out: `test.skip(!isPhone(project.name), '<reason>')`.
- After a change of the cards, also call `expectNoSidewaysScrolling` and `expectCardsToHoldTheirContent`, with a long value.

**Sample data:**

| File | Used by |
|---|---|
| `data/` | The real first roles and locations, for everything below |
| `tests/seed/` | Six locations instead of 116,000, for unit tests that need roles and places: `seedDatabase(database, exampleSeedDirectory)` |
| `scripts/sampleData.ts` | Three machines, for `pnpm dev` and for browser tests that open `/` without an address. Added only to a database without machines: delete `.data/` to get a changed sample. It has no domains and no records, so `readable.spec.ts` sees an empty page Domains there |
| `tests/end-to-end/manyMachines.ts` | Fifty machines, for tests with `startOwnFleet({ prepare: addManyMachines })`. `prepare` gets the migrated `Database` with the first roles and locations in it, so a test can also insert its own rows |

The four projects share the server with the three machines, so a test that changes something starts its own Fleet.

### Tests of the worker, Settings, backups and updates

| File | Covers |
|---|---|
| `tests/integration/containers.test.ts`, `tests/unit/containerEnvironment.test.ts` | What each process can reach, see there |
| `tests/integration/worker.test.ts` | The built worker starts, makes Fleet's keys, leaves a job of an unknown type alone and stops cleanly. It saves the times of polls each minute and at the end, and stops cleanly when it cannot. It sends the heartbeat while the built web app runs, and none after that has stopped |
| `tests/unit/runJob.test.ts` | Steps in order, skip, failure, run again, cancel, interruption, hidden secrets, a full disk, and `runCommand` |
| `tests/unit/setUpMachine.test.ts` | The jobs `read_host_key`, `test_login`, `set_up_machine`, `set_up_proxmox_node` and `update_names` from start to end, and `readProxmoxNodes`. See "The stand-ins for ssh and Ansible" |
| `tests/unit/lockdown.test.ts` | The jobs `lock_down_machine` and `turn_off_first_login`, `lookAtLockedMachines`, and what the page says about public SSH. It has stand-ins of its own |
| `tests/unit/health.test.ts` | The rules of the health status, each against those that come after it, old data, slow schedules, a machine that may be off |
| `tests/unit/monitoring.test.ts` | What the status is made from: limits, the end of a key, findings, traffic, and answers in an unknown form |
| `tests/unit/planLinks.test.ts` | Which machine a device is: capitals, two with one name, a machine that was installed again, links of the owner |
| `tests/unit/homeGateway.test.ts` | The way into a home, two homes with the same addresses, the command that ssh gets, both host keys, a gateway that is off or has another key, network devices, and the open ports of a home as findings, without its address anywhere. A script stands in for `ssh` and runs the fixed scripts of Fleet |
| `tests/unit/readTailscale.test.ts` | The poll of Tailscale from start to end with `fakeTailscale.ts`, and what the owner does on Discovered |
| `tests/unit/warnings.test.ts` | Which machines have a warning on the dashboard, and which must not |
| `tests/unit/planRecords.test.ts` | Which records in DNS are made, changed and left alone |
| `tests/unit/proxmox.test.ts` | Guests and storage of a node: new, gone, replaced, removed. Its job and the look every 5 minutes are in `setUpMachine.test.ts` |
| `tests/unit/setupPlan.test.ts` | What the owner reads before a setup. That the job skips the same steps is in `setUpMachine.test.ts` |
| `tests/unit/heartbeat.test.ts` | The signal: each answer of the external service, each answer of a web app that does not work, a socket that was removed, blocked, or replaced also in the moment after it was made, and that its address is nowhere in errors, events or pages |
| `tests/unit/uptimeTargets.test.ts` | Which targets are refused, with hostile input. The script for other machines runs for real in the `bash` of this computer, against a server on loopback |
| `tests/unit/uptimePlaces.test.ts` | The real place of the Fleet host against a server on loopback: redirects, each kind of target that a redirect may not lead to, and a fault of Fleet. Then the same answers and the same silent name servers, also for one address family, for it and for the real script, which must agree. A place that sends 4 MB in one line must not hold up the worker |
| `tests/unit/uptimeRounds.test.ts` | Monitors from the first failure to the message: states, one place that fails, one message for a machine, pauses, changes, hours, and what the form offers. The places are stand-ins |
| `tests/unit/dokploy.test.ts` | The client of Dokploy with `fakeDokploy.ts`, which plays its API with the recorded answers of a read-only and a full key in `tests/recorded/dokploy.json`: services and where they are, which key can change something, what is repeated, and a marked secret in every answer that must be nowhere afterwards |
| `tests/unit/certificates.test.ts` | The sealed files of certificates, the setting for the authority, one delivery for each machine, the certificates in Dokploy, and the stand-in for Let's Encrypt with the library `acme-client` and the client of Porkbun |
| `tests/unit/setUpMachine.test.ts`, "preparing a machine for Dokploy" | The step `dokploy` with `fakeDokployServers.ts`, which keeps its servers: twice, cut off after the server was added, a new address, two servers, another login, a setup that says it worked and did not, Dokploy that is down and a web port that is taken: the setup ends all the same |
| `tests/unit/dokployKeys.test.ts` | The test of the two keys as a job: swapped, wrong, replaced, Dokploy away, and that no key is in a job, an event, a log or a file that is not sealed |
| `tests/unit/dokployDomains.test.ts` | The records and monitors that the domains in Dokploy suggest: wildcards, aliases, a move, a CDN, a domain that is not managed |
| `tests/unit/victoriaLogs.test.ts` | The client of VictoriaLogs with servers that are slow, endless, broken, cut off or refuse, and two servers of which only one counts |
| `tests/unit/services.test.ts` | What runs on the machines: the poll of Dokploy with incomplete, missing and planted answers, the containers of Pulse from `tests/recorded/pulseContainers.json`, which state follows from which source, and 5000 containers on one machine |
| `tests/unit/logs.test.ts` | Counting, reading, hiding and silence of logs, with servers that are away, broken or behind, and answers recorded in `tests/recorded/victoriaLogs.json`. That no text of a line leaves the saved reading |
| `tests/end-to-end/logErrors.spec.ts` | The tab Errors with hostile lines, hiding and showing again, a failed reading, and the column of the dashboard |
| `tests/unit/readPulse.test.ts` | The poll of Pulse from start to end with `fakePulse.ts`, which plays its API with the recorded answers in `tests/recorded/pulse.json`: linking, Discovered, traffic, wrong tokens, Pulse stopped |
| `tests/unit/trueNasInPulse.test.ts` | TrueNAS through Pulse with recorded answers: every part, the severities, old data, a part that fails, apps, the change between the two sources, and the look from outside |
| `tests/unit/trueNas.test.ts` | TrueNAS with a key in Fleet, from the key to the message: the certificate, each refusal, old data, a failed pool, the gateway, that every job is refused, and that the key is nowhere. `tests/fakeTrueNas.ts` plays the API over TLS with recorded answers |
| `tests/unit/setUpTrueNas.test.ts` | The setup with a temporary key: the list, each refusal, the exact changes, a second run, keys that are taken back, a job that is cancelled or cut off, connections of Pulse that are or may be this system, the log servers with those of the owner beside them, and that no key is anywhere. `tests/fakeLogServer.ts` says which logins arrived. `tests/fakeTrueNasSetup.ts` lets the fake TrueNAS be changed |
| `tests/unit/sftpClient.test.ts` | The SFTP client against hostile answers: names, lengths, lists and folders without an end, and the list of what it can send |
| `tests/unit/sftp.test.ts` | SFTP storage from the login to the alert, with the code of the worker. `tests/fakeSftp.ts` stands in for `ssh` and the server behind it, and writes down each request |
| `tests/end-to-end/sftpStorage.spec.ts` | The same in the browser, with the code of the worker, and the price in the total of the dashboard |
| `tests/end-to-end/trueNasSetup.spec.ts` | The same in the browser, up to the job that says what is true about the key |
| `tests/end-to-end/trueNas.spec.ts` | Adding a system, its key, its certificate, a failed disk and a refused key in the browser, and a system that only Pulse reads. The test plays the worker |
| `tests/unit/pulseSetup.test.ts` | The tokens of agents, and Proxmox nodes in Pulse |
| `tests/unit/traffic.test.ts` | Periods with every reset day, counters that start again, and which interfaces count |
| `tests/end-to-end/usage.spec.ts` | The tab Usage with new and with old data, and the access to Pulse in Settings |
| `tests/unit/tailscaleAccess.test.ts` | Entering, testing and removing the client of Tailscale. `tests/fakeTailscale.ts` plays its API with recorded answers |
| `tests/unit/tailnet.test.ts` | The key for joining by hand, finding a machine by its name, Fleet's own address |
| `tests/unit/ansible.test.ts`, `secrets.test.ts` | The inventory, the lines made from Ansible's events, locked files, what `hideSecrets` finds |
| `tests/end-to-end/job.spec.ts` | Start a setup, follow it live, run again, cancel, a log that comes in parts. The test plays the worker |
| `tests/end-to-end/setUpMachine.spec.ts` | The screens before a setup, on `machine-07` of `addManyMachines`: password, key, Tailscale SSH, home, changed fingerprint, a corrected address, refused logins. Also that the password is in no answer, log or file |
| `tests/end-to-end/publicSsh.spec.ts` | Closing public SSH from the page, also at home and for the Fleet host, and turning off the first login |
| `tests/end-to-end/proxmox.spec.ts` | Storage and guests on the page of a node, and the command with which one joins |
| `tests/end-to-end/namesPreview.spec.ts` | The names in DNS that the review and a new identifier show |
| `tests/unit/guides.test.ts` | The guides against the code: links and headings, labels of the screens, options of `install.sh`, commands, and one part for each scheduled task with its first schedule. For a change of documents only, run `pnpm lint`, this and `tests/unit/lockdown.test.ts`: the two tests compare some commands in `docs/operations.md`. Nothing else in `docs/` is compared with anything |
| `tests/unit/setupCommands.test.ts` | The commands that the owner copies. Nothing runs them on a real machine |
| `tests/unit/startFleet.test.ts` | `tests/startFleet.ts`, which starts Fleet for a test: it tries another port when the first one was taken meanwhile, and `startProcessGroup` leaves no program behind, also when the test run is killed. Use that one for a command that starts programs of its own |
| `tests/unit/jobs.test.ts` | Claiming a job, jobs that were cut off, how a job ends, and that the pages can see each end of a job or a step |
| `tests/unit/oldData.test.ts` | That what was read before the end of a job is read again, also an answer that was on its way, and is there for the open page until then. With the real `QueryClient`. Also that no route reads with `staleTime: 'static'` |
| `tests/end-to-end/oldData.spec.ts` | With slow answers: no empty picture and no lost place when going to a page, back and forward, while no job waits, while one waits, and when one ends before the click or during it. What a page says when the sign-in was taken away, and that it asks no more |
| `tests/unit/schedules.test.ts` | First schedules, switched off, missed runs, failures, runs that were cut off, 90 days. Of `scheduledTasks.ts` only that nothing starts during an update, in `updates.test.ts` |
| `tests/unit/timing.test.ts` | When a schedule is next due: both changes of the clocks, windows, the spread over machines, what counts as old |
| `tests/unit/machineSchedules.test.ts` | Schedules of machines against the default, changes without a restart, runs that were asked for, at most 4 machines at once when nothing is set, a busy machine, polls, the outbox |
| `tests/unit/changeSchedules.test.ts` | What the pages of schedules show and save: own schedules, reset, minimums, **Run now**, the notice, and that the next runs are those that the scheduler starts, also when the clocks change |
| `tests/unit/sendNotifications.test.ts` | The three formats, hostile text, pauses, two addresses, redirects, a killed and a stopped worker, the daily summary, and that no address is in the database, the log or the page. `tests/receiver.ts` is a real server on this computer that answers, refuses or hangs. One test waits 10 seconds for it |
| `tests/end-to-end/settings.spec.ts`, `tests/unit/settingForms.test.ts` | On every page of Settings: nothing is saved by changing a control, **Save** is disabled until something differs, and no entry of the breadcrumb is a link. A form that is open on two pages |
| `tests/unit/notificationPanel.test.ts`, `tests/end-to-end/notificationPanel.spec.ts` | The panel behind the bell: what is open, reading, dismissing and its refusal, **Fix it** with its preview, an error that stays for 10 seconds. The data is that of `firewall.spec.ts` (`firewallData.ts`). `expectReadableEntries` is called in the tests of every caller of `notify` |
| `tests/end-to-end/schedules.spec.ts`, `notifications.spec.ts` | Both pages of Settings and the tab of a machine. The worker does not run there |
| `tests/unit/readMachine.test.ts` | The audit without a job, with a stand-in for `ssh`: what is saved, that a failed login changes nothing, a job that starts meanwhile, the Fleet host |
| `tests/unit/listMachineUpdates.test.ts`, `tests/end-to-end/updatesPage.spec.ts` | The page Updates: how urgent each state is, which machines are listed, filter, sorting, the count on the dashboard, and that 100 machines take under 500 ms |
| `tests/unit/queriesPerPage.test.ts` | That the lists of the dashboard and of the page Updates, the page of all schedules, and the look at who follows the default of the automatic updates, make as many queries for 100 machines as for 10 |
| `tests/unit/machineUpdates.test.ts`, `tests/end-to-end/machineUpdates.spec.ts` | The updates of machines: what the page says about an audit, support dates, the schedule, who is refused, and the jobs with a stand-in for `ssh`. The script that installs is not run by any test: try a change of it on a real machine |
| `tests/unit/updateRun.test.ts` | Updates on several machines: the order, the 10 minutes after the first, what stops them, a stop of the worker, who is refused, and the rule about home gateways |
| `tests/unit/restartWindow.test.ts` | The restart window with a stand-in for `ssh`: a window over midnight, what refuses a restart and what it waits for, a machine that does not come back, a stop of the worker. On a real machine: `touch /var/run/reboot-required`, a full check, and a window that opens in a minute. After a run in the last days a changed window waits, so delete that row of `schedule_run`. Without `tailscaled` at the start the machine does not come back |
| `tests/unit/fixes.test.ts` | What each finding is turned into, who is refused, the commands for the Fleet host, and the jobs with stand-ins for `ssh` and Ansible: the hash of the preview, the undo, a login that fails, a cut-off. It blocks `node:net`, so it can never ask a real port |
| `tests/end-to-end/firewall.spec.ts` | The tab Firewall and **Fix it** on a computer and a phone: rules, ports, the form, the preview, refusals, the Fleet host |
| `tests/unit/ownFirewallFiles.test.ts` | The files of UFW that Fleet knows as its own against the tasks and programs of all roles, and against the checksums that a real machine had |
| `tests/unit/checks.test.ts` | The checks on the recorded audit, changed for each case: what is a finding, how loud, how often it is told, accepting, jobs, answers in part or none. Each case about a finding that must not end was once a fault. "When what a finding is about is not there any more" takes away UFW, Docker and other parts for each check, and a new judge with `notThere` belongs in its list |
| `tests/unit/lookFromOutside.test.ts` | The look from outside with a stand-in for `ssh`: which ports, IPv6, the Fleet host, a machine that lies or fails, and `quick_check` |
| `tests/end-to-end/checks.spec.ts` | The page Checks, the tab of a machine, accepting, and Settings > Checks, on a computer and a phone. The findings are made up by `addSampleChecks` |
| `tests/unit/diagnostics.test.ts` | Settings > Diagnostics: median and 95%, periods and filters, what counts in no time, a second try of a job, why a task waited, and that a changed limit holds without a restart. How long the parts of a login take is in `readMachine.test.ts`. The speed with many rows has no test: the numbers in "Limits and measured times" in `docs/architecture.md` were measured by hand |
| `tests/unit/diagnosticGraphs.test.ts` | The graphs of that page: the sums and their order, medians with a stuck run and with equal values, what runs at once at the edges of a part and of the period, jobs that pause, what is not known, and the axes. Their speed was measured by hand too |
| `tests/unit/pollRecord.test.ts` | How long polls take: savings in between, the edge of an hour, a saving that fails halfway or on a full disk, a stop of the worker, how far the buckets are off, 90 days, and what the page makes of it. What it costs was measured by hand: see "The times of polls" in `docs/architecture.md` |
| `tests/end-to-end/diagnostics.spec.ts` | That page: sorting, one row for each machine, the single runs, filters that survive a reload, the graphs with the period, a press on a bar and the keys, the hours of a poll, and the old numbers while another period is read |
| `tests/end-to-end/firstRun.spec.ts` | From an empty database to the first new machine, and the panel "Getting started": where each line leads, a key that takes its line away, one that stops working, **Skip** and **Show skipped**, and no panel where all was done before. Which items are open is in `tests/unit/setup.test.ts` |
| `tests/end-to-end/general.spec.ts` | Settings > General: saving the two limits, and an empty list of reserved names, which leaves nothing to do in "Getting started". Choosing the timezone is in `schedules.spec.ts` |
| `tests/unit/hardware.test.ts` | The ten checks of the hardware, the counters, restarts, the message for the provider and when a self-test is refused, with hostile names of disks. One recorded and one made-up answer |
| `tests/end-to-end/hardware.spec.ts` | The tab Hardware of a failing machine, of a virtual one and of the Fleet host |
| `tests/unit/audit.test.ts` | The form of what `fleet-audit` says, on two recorded samples and a made-up one |
| `tests/unit/iplocate.test.ts` | The key of iplocate.io, what is sent and what never is, the fallback after each failure, and that no lookup changes a provider |
| `tests/unit/maxmind.test.ts` | The choice of the fallback database, the keys of MaxMind, the download of GeoLite2, and its license: age, deleting, and what is kept of it |
| `tests/end-to-end/iplocate.spec.ts`, `maxmind.spec.ts` | The card Location lookup, the suggested provider, and the source beside each value |
| `tests/unit/dbIpCityLite.test.ts` | Lookup and download of the location database, also in the hourly look of the worker and with the monthly task |
| `tests/unit/backups.test.ts` | Restoring, refusing a damaged file or another name, the 14 days, the list |
| `tests/integration/database.test.ts` | The commands of `dist/web/database.js`: output and exit codes |
| `tests/unit/updates.test.ts` | The list of releases, `startUpdate`, `settleUpdate`, no work during an update |
| `tests/end-to-end/update.spec.ts` | Both pages of Settings in a browser. "updates, connects again after the restart, and says how it went" **plays the updater**: it writes the status files and restarts Fleet. "makes a backup and shows it" presses **Back up now** |
| `bootstrap/roles/fleet_app/tests/test_fleet.py` | The decisions of the `fleet` program, with containers and database replaced: requests, which version is allowed, checks of a release, watching, undoing, downgrading. `CUT_OFF_STATES` has the containers that a kill or a power failure leaves, with a pretended Docker that behaves as Compose 5 did |
| `bootstrap/roles/tailnet_services/tests/test_fleet_pulse_backup.py` | Backups and restores of Pulse on real files, with Docker and Pulse played: links, damaged and forged archives, a full disk, requests of the app, and a power cut at every change of a file |
| `bootstrap/roles/tailnet_services/tests/test_fleet_pulse.py` | The program that runs Pulse through Dokploy and makes its tokens, with made-up answers of both: a second run, a revoked token, a run that was cut off, the lock |
| `tests/unit/pulseBackups.test.ts` | What the app asks the machine for, and what it reads |
| `bootstrap/roles/fleet_app/tests/test_install_version.py` | Which version of a clone `install.sh` accepts. It cuts the functions out of the script by their names |
| `bootstrap/roles/fleet_app/tests/test_install_closed.py` | What `install.sh` says at its end about public SSH on a machine that is marked as closed |
| `bootstrap/roles/fleet_app/tests/test_install_wait.py` | How long `install.sh` waits for a machine that does not answer, that it repeats a dropped login but never a refused one, and how it notices that a lockdown was undone, with a clock of its own |
| `bootstrap/roles/fleet_app/tests/test_install_certificate.py` | What `install.sh` says when Let's Encrypt refuses a certificate, for each limit, and that it goes on. The lines are in the form of the sources of Tailscale and Let's Encrypt |
| `bootstrap/roles/fleet_app/tests/test_install_reconnect.py` | What `install.sh` says about options that a setup which runs already does not take |
| `bootstrap/roles/fleet_app/tests/test_worker_network.py` | That the firewall and `compose.yaml` name the same bridge, and that only the worker is on it |
| `tests/unit/porkbun.test.ts` | The client against recorded answers: repeating, waiting, refusals, answers in another form |
| `tests/unit/porkbunAccess.test.ts` | Saving, testing and removing the keys, and that they are nowhere else |
| `tests/unit/machineNames.test.ts` | The names of a machine in DNS: conflicts, changes outside Fleet, answers that were lost |
| `tests/unit/domains.test.ts` | Reading the domains, **Managed**, taking over records, and records that were changed outside, against the fake Porkbun |
| `tests/unit/searchRecords.test.ts` | The search in the tabs of the page Domains, and the domains in its address |
| `tests/unit/findings.test.ts` | What the page Domains says once about all records with the same finding |
| `tests/unit/changeNames.test.ts` | Pointing a name with every kind of address, moving it, other records, undo, new addresses, extra records of others, two managed domains, and the names of a machine, against the fake Porkbun |
| `tests/unit/checkService.test.ts` | The check before a name points at a machine, with the health of the machine. `askSite` asks a server of the test, and the rest plays its answers |
| `tests/unit/movingService.test.ts` | Moving a name with the real job and the fake Porkbun: waiting for the nameservers and then public DNS, testing the site, a worker that stops in the middle, **Point back**. The DNS servers and the sites are played, and the clock is moved by hand |
| `tests/unit/silentDns.test.ts` | Another job starts at once beside 12 that wait for a DNS server without an answer. With real time and a silent server of the test |
| `tests/unit/askDns.test.ts` | Asking a DNS server, which the test runs on this computer. No test asks a real one |
| `tests/end-to-end/domains.spec.ts` | The page Domains. `runJob` does the next job with the real steps of the worker and the fake Porkbun, except the check of a service, the wait for public DNS and the test of the site, which it plays. The only test that measures the contrast of records, findings and History, in light and dark: a new text beside a record belongs there |
| `tests/end-to-end/integrations.spec.ts` | The keys in Settings > Integrations |
| `tests/unit/saveFinding.test.ts` | What a job learned about a login is saved after a wait, and also when the job is stopped |
| `tests/unit/pagesFromCopy.test.ts` | On a full disk the pages of jobs, integrations, disks, ways into a machine and the times of polls read the same from the copy |
| `tests/unit/fullDisk.test.ts` | What the app does with the errors of a full disk: reading from a copy, restoring in place, the worker that waits. The errors are made up, the disk is not full. A start of `web` and the worker after a clean stop, without room for a new file, is in `tests/integration/worker.test.ts` |
| `bootstrap/roles/fleet_app/tests/test_secret_key.py` | Where `FLEET_SECRET_KEY` comes from and that it stays the same: only in `settings.env`, only in the second file, in neither, different in both, damaged. Also that the most detailed output does not show it |
| `bootstrap/roles/fleet_app/tests/test_install_owner.py` | How `--owner-login` replaces an empty answer, and when it is refused |
| `bootstrap/roles/fleet_app/tests/test_preflight.py` | Which listeners make `preflight.sh` refuse a machine, also while its SSH server is stopped or missing |
| `bootstrap/roles/fleet_app/tests/test_install_ports.py` | How `install.sh` learns and checks the ports, whether an address is on the tailnet, that its defaults are those of the roles, and the files that `start.sh` writes for `--build` and `--allow-downgrade` |
| `tests/unit/unwrapNotes.test.ts` | The notes of a release with one line for each paragraph, as GitHub needs them |
| `tests/unit/benchmarks.test.ts` | The comparison with the first runs, the rules for the network, and the whole job with a stand-in for `ssh`: skipped, waiting, cancelled, a worker that stops, a machine that is gone |
| `tests/end-to-end/benchmarks.spec.ts` | The tab Benchmarks with charts and table, a retired machine, and Settings > Benchmarks |
| `tests/unit/version.test.ts` | The same version in `package.json` and `bootstrap/VERSION`, with notes |

No test covers `fleet restore` or an update with real containers. That is done by hand: see "Releases, updates and backups".

### The stand-ins for ssh and Ansible

In `tests/unit/setUpMachine.test.ts` the object `programs` has a small shell script for each of `ssh-keyscan`, `sshpass`, `ssh` and `ansible-playbook`. Before each test they are written into the temporary folder `fakes`, which is first in
`PATH`. The worker's own code runs unchanged, except that `probePort` and `waitForPort` can be replaced (`ports.probe`, `ports.wait`). `ports.wait` is the real one by default and asks a small server that the test opens on 127.0.0.1. No test asks another machine. `runNext()` claims the next job and runs it.

- **How `ssh` finds its answer:** it looks at its last argument, the command, in a `case`. A script for root all has the same command (`asRoot`), so that one is told apart by words in the input, such as `END_OF_FLEET_AUDIT`.
- **A command that it does not know gives no output and exit code 0.** So a step with a new command needs a new line in that `case`.
- **A script for root that it does not know gets the answer of the check in `preflight`** (`sudo=works`, `system=debian-13` and so on). So a new script needs a line in the inner `case`, by a word that only it has.
- **A test changes the answers with files in `fakes`:**

| File | Effect |
|---|---|
| `audit.json` | The answer of `fleet-audit`. Without it `audit-before.json`, or `audit-joined.json` once the machine has joined |
| `node`, `token.json` | What a Proxmox node says about itself, and the answer to making its account |
| `sudo-asks` | sudo wants a password from the user `debian` |
| `occupied` | Something uses port 80 |
| `armed`, `mark` | An undo is armed, the machine has the mark of the lockdown |
| `closed-<argument>` | The login is refused when ssh gets that argument, such as an address |
| `slow-<command>` | That command takes 30 seconds |
| `fail-<tag>`, `lost-<tag>`, `cut-off-<tag>` | Ansible fails, loses the machine or hangs in the run with that tag |
| `closed-root` | Ansible cannot log in as root |

- **What they keep there:** `ssh.log` with every call of `ssh`, `tags` and `playbooks` with the runs of Ansible, `inventory-<tag>`, and `added-key`.

`tests/unit/lockdown.test.ts` works alike with its own `programs` for `ssh` and `ansible-playbook` and other files. The comment above them names the main ones.

### Services and files in tests

**Porkbun in tests.** `tests/recorded/porkbun.json` has real answers with example values. `startFakePorkbun` in
`tests/fakePorkbun.ts` is a small server that gives them, keeps records, and can lose an answer (`beforeAnswer`), lose or refuse a change (`changesAre`), or refuse requests as too many (`refusals`).
It knows `example.dev`, and what a test adds to `domains`. Change its `records` to play somebody who changes them at Porkbun. Point
`FLEET_PORKBUN_ADDRESS` to it. No test asks the real service. After a change to the client, try it once by hand with a domain for
tests, names that start with `fleet-test-`, and addresses for documentation, and compare the list of records before and after.

**For certificates** there are three stand-ins. None of them asks a real service.

- `tests/testCertificates.ts` is an authority made with `openssl` for each run. `makeFiles(names, days)` gives a certificate with its key, and `authorityCertificate` is what a client has to trust. Every certificate starts now: to see an old one, move the clock of the test.
- `tests/fakeAcme.ts` plays Let's Encrypt. It checks signatures, nonces and the names in the request, and looks for the TXT record through the function that a test gives it, such as one that reads `records` of `fakePorkbun.ts`. A test sets `days`, `renewalWindow`, `remembersProofs` and `problems`
  (`tooManyCertificates` is the limit of Let's Encrypt), and reads `calls`. Point `FLEET_ACME_DIRECTORY` to its `directory`. Its answers were compared with those of Pebble 2.8.0. It knows account keys of RSA and on the curve P-256. Like Let's Encrypt, and unlike Pebble, it refuses a name beside a wildcard that covers it.
- `addDokployCertificates` in `tests/fakeDokployCertificates.ts` lets a stand-in for Dokploy keep certificates: what it has in its database and what is in the files of each server, which differ after an error.

### The images

```
docker build --file docker/web.Dockerfile --tag fleet:web .
docker build --file docker/worker.Dockerfile --tag fleet:worker .
```

There is no script for the rest. Run both on one new volume and one network with `--read-only --tmpfs /tmp --cap-drop ALL`,
and publish `web` on `127.0.0.1`. Check that:

- `web` becomes healthy and logs `The database is up to date`. On the new volume `applied` is the number of files
  `drizzle/*.sql`, and after a restart it is 0. The worker says it is ready.
- `/` gives 401 without a login, 403 with another one and 200 with the owner's.
- The owner's login sent from a container on the same network gives 401.
- `ansible --version` works in the worker, `/app/bootstrap` has the roles, `ansible-galaxy collection list` the collections, and both stop with exit code 0.

## Checking bootstrap/ without a server

In `bootstrap/`, with a virtual environment in `.venv` (ignored by Git) that has `requirements.txt` and
`ansible-lint`, and the collections from `requirements.yml` installed with `--no-deps`:

```
ansible-lint --offline --profile production central.yml machine.yml proxmox.yml roles/*
shellcheck -x -P .. install.sh remote/*.sh roles/firewall/files/* roles/firewall/tests/*.sh roles/lockdown/files/*
```

Use ShellCheck 0.11.0, the version that the workflow pins as an image. An older one names other findings and fails. Run it
without `-S warning`: the workflow fails on every finding.

What else runs without a server, all of it also in `.github/workflows/ci.yml`:

| Command | Covers |
|---|---|
| `python3 -m unittest discover bootstrap/roles/audit/tests` | The program `fleet-audit`. The class `Rehearsal` loads the lines in `loading.json` with the real UFW in a network namespace, on top of the files in `tests/ufw`, because those of a package differ between versions. It also takes away each thing that the trial needs. It is left out where `ufw` or the right to make one is missing. On Ubuntu 24.04 that needs `sudo`, as in `ci.yml`. `test_renew.py` runs the tasks that decide whether the Fleet host's saved answer is renewed, also after new log servers, so `ansible-playbook` must be in the `PATH` |
| `python3 -m unittest discover bootstrap/roles/benchmark/tests` | What is in the way of a benchmark, the forms of `fio`, `iperf3` and `openssl`, and the traffic limit. Measures nothing |
| `python3 -m unittest discover bootstrap/roles/proxmox_firewall/tests` | The firewall rules of a Proxmox node, for made-up nodes. Ansible works out the real variables, so `ansible-playbook` must be in the `PATH`. Whether Proxmox accepts the rules shows only on a node |
| `python3 -m unittest discover bootstrap/roles/firewall/tests` | The undo tool, in a namespace with its own `/etc` and `/var/lib` of a fixed size, and stand-ins for systemd, UFW, the clocks and Proxmox: a full disk, a damaged state, the deadline, the tries, a run that is stuck, programs and locks that hang, SSH settings that do not start, and which role may confirm. It shows nothing about the real firewall. Needs `unshare` for a normal user, or root |
| `python3 -m unittest discover bootstrap/roles/firewall_rules/tests` | Which rules are refused, what UFW makes of one rule, its commands, and the rules after a change. `results.json` has the cases, which `tests/unit/compareWaysIn.test.ts` uses too, and `loading.json` those about what UFW loads from its files, which `tests/unit/findFileOpening.test.ts` uses: add one there, and both sides are tested. Runs no `ufw` |
| `python3 -m unittest discover bootstrap/roles/log_server/tests` | The tokens of a log server: what is taken, which paths each gets, and what counts as proof. Days from the future: when the store restarts for them. With `FLEET_VICTORIA_LOGS=<path of victoria-logs-prod>`, also a real store on this computer that is flooded with lines of the next two days, with the setting of the role and with the default. Without it those two tests are skipped, also in CI |
| `python3 -m unittest discover bootstrap/roles/logs/tests` | `fleet-logs`: the folders of what waits, how far the upload goes back after a crash, and what it counts. Runs no `vlagent` |
| `python3 -m unittest discover bootstrap/roles/remove_access/tests` | Taking out a key, also through links, what is refused, the undo and its two clocks, and what it reserves and does on a full disk. Runs no `usermod` or `docker` |
| `python3 -m unittest discover bootstrap/roles/tailnet_services/tests` | `fleet-pulse` and `fleet-pulse-backup`, with Docker, Dokploy and Pulse played |
| `python3 -m unittest discover bootstrap/roles/fleet_app/tests` | The `fleet` program, the parts of the installer that the files `test_install_*.py` and `test_preflight.py` are named after, and how the role keeps Fleet's secret key. `test_secret_key.py` runs the real tasks, so `ansible-playbook` must be in the `PATH` with the collections in `ANSIBLE_COLLECTIONS_PATH`, and it needs `unshare` for a normal user, or `sudo` without a password. Only with `sudo` can it see that a file has the wrong owner. The others need Python and bash, and two tests of the `fleet` program ask a running Docker which containers there are |
| `scripts/test-bootstrap.sh debian:13` | The roles `base`, `automatic_updates`, `user`, `sshd` and `audit` in a container, and that a repeated run changes nothing. See "Releases, updates and backups" |

**No automated test** covers the rest of `install.sh` or the other roles: `tailscale`, `firewall`, `docker`, `lockdown`, `dokploy_panel`,
`dokploy_remote`, `pulse_agent`, `logs`, those for Proxmox nodes except the rules of the firewall, and the tasks of `tailnet_services`, `firewall_rules` and `remove_access`, and of `fleet_app` other than `secret_key.yml`. They are tested on real servers only.
The command for `ansible-lint` is the one that CI runs. `roles/*` brings in every role, also those for Proxmox nodes, and
the three playbooks are named one by one: a new playbook has to be added to the command in `ci.yml` and here.
The scripts of the roles have no file ending, so a search for `*.sh` misses them.
Not checked: `before.init.j2` and `after.init.j2` of the firewall role, because they are templates.

The pinned ansible-core runs on Python 3.12 to 3.14 only. On 3.15 it stops with `module 'dataclasses' has no attribute
'_is_type'`. `uv venv --python 3.13 .venv` helps.

### fleet-audit

```
python3 -m unittest discover bootstrap/roles/audit/tests
```

Needs only Python. `samples/` holds output recorded on each supported system, with example addresses. When a system is
added or its output changes, record it again with the commands that `fleet-audit` runs, and replace every real address.
Example addresses count as `reserved`, never `public`, so scopes are tested separately.

`tests/recorded/fleetAudit/` has the sections `system`, `hardware` and `network` of the whole output, recorded on DigitalOcean on
2026-12-30. There the addresses were replaced afterwards, so the scope is still `public`. The app's tests and the browser tests
read them. They are from before `fleet-audit` reported partitions, so they also test an older version.

`machine-after-setup.json` is the whole answer of 1.6.0 on a virtual machine with Ubuntu 24.04 after all roles, recorded on 2026-12-31 with addresses, names and hardware replaced. `later-checks.json` has
the checks that came with 1.7.0, written by hand, and the tests of the system details count on what is in it. `docker-and-proxmox.json` has the same checks recorded: the same day on a virtual machine with Ubuntu 24.04 and Docker, with fewer packages
and units, and `proxmox.firewall` from a virtual machine with Proxmox VE 9.3. `requested_port` was added to it later. No physical machine was there for `hardware.maker`.
`bootstrap/roles/audit/tests/proxmox-firewall/` has the rules and files of that node, and `docker/` what Docker said about three containers. After recording again, compare the whole answer with `src/shared/audit.ts`: a wrong type there makes a check unknown.

**No physical machine, container, RAID, LVM, ZFS or Btrfs was recorded.** `bootstrap/roles/audit/tests/storage/` has made-up output of
each program, written by hand and compared with no real machine, for five machines. The files `disks-*.json` in `tests/recorded/fleetAudit/` are what
`fleet-audit` made of it, with made-up sizes of the filesystems. After a change of the format, change both. On the first real machine with
one of these, compare the Disks tab with `lsblk`, `cat /proc/mdstat`, `zpool status`, `pvs` and `btrfs filesystem show`.

`hardware-damaged.json` has the sections `kernel` and `health`, recorded on 2026-12-31 on a virtual machine with Ubuntu 26.04 and damage made on purpose: an ext4 image with errors, a RAID 5 without one disk, a place mounted read-only, and ZFS and Btrfs with damaged data. `is_broken` and `identifier` were added to it later, and its messages were put into the form of `kernel.log`.
`made-up-failing-hardware.json` is **made up**: failing SATA and NVMe disks, a worn SSD, ECC errors and heat. In `bootstrap/roles/audit/tests/smart/`, the files `recorded-*` come from disks of QEMU and `made-up-*` were written by hand from the source of smartmontools. **No real disk was read.** On the first physical machine, compare the tab Hardware with `smartctl -x` of each disk.

**To make the damage on a virtual machine of your own:** loop devices on image files. `mdadm --create` over three of them, then `--fail` and `--remove` one. For ext4, `echo 1 > /sys/fs/ext4/<device>/trigger_fs_error`. For a read-only place, a line with `rw` in `/etc/fstab` and `mount -o remount,ro`. For self-tests, a SATA disk of QEMU, because its SCSI and virtio disks have no SMART.

## Questions to the log servers

What counts as an error is a question that only VictoriaLogs can run. `tests/logCases.ts` has lines of many loggers, with what Fleet must make of each. `tests/unit/logs.test.ts` fails when a question is not the one that was tried.
After a change of `src/server/logs/errorQuery.ts` or of the version of VictoriaLogs, start an empty one with the program from the archive in `docs/integrations.md` and run:

```bash
./victoria-logs-prod -storageDataPath="$(mktemp -d)" -httpListenAddr=127.0.0.1:9428 &
FLEET_TEST_LOG_SERVER=127.0.0.1:9428 pnpm exec tsx tests/recordLogAnswers.ts
```

It prints each line that is not as wanted, also of those that are known to be harmless. When all are, it writes `tests/recorded/victoriaLogs.json`. It sends some lines twice, as a machine does after a crash, and the counts must not change. Use a new folder each time, because old lines change the answers.

## Location lookups in tests

`tests/fakeIplocate.ts` plays iplocate.io with the answers in `tests/recorded/iplocate.json`, and `tests/fakeMaxmind.ts` the downloads of MaxMind with the storage behind them. `FLEET_IPLOCATE_ADDRESS` and `FLEET_MAXMIND_ADDRESS` point Fleet to them.
**Never put a part of a real GeoLite2 file here**: its license does not allow that.

`tests/locationDatabase.ts` builds a small file in the format of DB-IP and MaxMind, from records in `tests/recorded/`, so that example
addresses have a place. The real file is never downloaded in a test. After a change to the matching, also try it by hand
with the real file: the made-up one has only the names that the test expects.

## Real servers

Tailscale, the firewall and lockdown are tested on disposable virtual machines, never with mocks alone.
A test must only ever connect to machines it created itself, and must check that before every connection.

### The keys of Tailscale and Porkbun in a test

Enter them as the owner does, in **Settings > Integrations** of the test Fleet, by hand or with a Playwright script on `https://<name>.<tailnet>.ts.net:8443`. The browser must be on a computer in the tailnet that is signed in as the owner, because a tagged machine gets 401.

- **Tailscale:** an OAuth client with **Auth Keys: Write** for the tag `tag:server` and **Devices, Core: Read**. Instead of the page, `fleet_tailscale_client_id` and `fleet_tailscale_client_secret` in `/etc/fleet/bootstrap.yml` work too, before a run of the installer.
- **Porkbun:** a key with the DNS permission, for a domain that is only for tests. There is no setting for it in the installer. A limit to an address at Porkbun has to allow the test machine; the page shows its address.
- **A script reads the keys from stdin or a file that only you can read,** never from its arguments, and prints none. Take no screenshot while they are in the fields.
- **Afterwards** press **Remove** for both, and delete the records in DNS and the devices in the tailnet that the test made.

### The installer on a new VM, with nobody present

```
./bootstrap/install.sh --machine-only --yes --name atlas --location nyc --admin-user alex --domain example.dev \
  --admin-key-file test.pub --ssh-identity test --ssh-option StrictHostKeyChecking=accept-new root@192.0.2.10
```

Set `XDG_STATE_HOME` to a temporary folder, so tests do not leave entries in `~/.local/state/fleet`. After a
rebuild, delete that folder, because the VM has a new host key.

Test on Debian 13, Ubuntu 24.04 and Ubuntu 26.04. They differ in how SSH starts, in time sync and in sudo.

- **Second run:** the same command must ask nothing and report `changed=0`. Do it once more after a restart, on a virtual machine that Proxmox
  made with cloud-init: its settings have `manage_etc_hosts: true`, and `/etc/hosts` must keep the full name.
- **Without `--machine-only`:** a later run must say that it uses it again, and not start `central.yml`.
- **Dropped connection:** kill the local `ssh` processes during "Upgrade all packages", and separately
  `install.sh` itself. The same command attaches again.
- **Failure:** put a wrong `fleet_timezone` in `/etc/fleet/bootstrap.yml`, run, correct it, run again.
  The first run changes nothing. After the second, `timedatectl` says `Etc/UTC`, and `date` in the `web` container has the
  time of `fleet_timezone`.
- **Cut off:** on the VM, `systemctl kill --kill-whom=all -s KILL fleet-bootstrap` as soon as `00-fleet.conf` exists, as
  soon as `jail.d/fleet.local` exists, and while `dpkg` unpacks. The same command must finish, both ports must listen,
  and `fail2ban-client get sshd bantime` must say 1800.
- **Power failure:** the same moments, with `echo b > /proc/sysrq-trigger`. This drops what is not on disk yet, which a
  normal restart does not.
- **Lockout:** before the first run, add one of the states listed under "Role: sshd" in `docs/bootstrap.md`, such as
  `AllowUsers root`. The run must fail, say why, and leave root's login working. To repeat this without rebuilding, use
  another SSH program such as `dropbear` on another port, started after the check for unused machines.
- **Another workstation:** on a finished machine, use an empty `XDG_STATE_HOME`, run without `--admin-user`, then with it.
  `fail2ban` must not ban.
- **Bots:** set `MaxStartups 1:100:1` on the new machine, and let another machine open port 22 for 6 seconds at a time with a
  pause of 2 seconds. The run must say that a connection ended before a login, and still finish.
- **`-p`:** start with `Port 2222`, and drop the connection after the `sshd` role. It must reconnect within a minute.
- **sudo with a password:** make a user in the group `sudo` with a password and a key, then remove root's key. Run once on
  a terminal and once with `--yes --sudo-password-file`. Use a password with spaces, quotes, `$` and a backslash, and also
  an admin user that is the first login user. The second run must not ask. Repeat the dropped connection and a restart.
  While it runs, search the command line and environment of every process on both sides for the password, and afterwards
  the journal, `/etc`, `/var`, `/opt`, `/tmp`, the installer's output and its state folder. A wrong password must leave
  no more than one `authentication failure` in the journal and no `/opt/fleet-bootstrap`. Test Ubuntu 26.04 too, because
  it has sudo-rs. Press Ctrl-C at the question with bash 3.2: the terminal must show what is typed again.
- **Other ports:** a new Fleet host with `--fleet-ssh-port 5922`. Then change `fleet_ssh_port`, `fleet_app_serve_port` and
  `fleet_dokploy_panel_serve_port` in `/etc/fleet/bootstrap.yml` and run again. The installer must log in on the new port, and the old
  ones must be closed from outside and on the tailnet. The run after it: `changed=0`. Do both once more after `--lockdown`.
- **A port that cannot work:** 22, 70000 and 8443 as `--fleet-ssh-port` and in the file. Both stop before "Copying bootstrap/". A
  playbook with `-e fleet_ssh_port=22` stops with `changed=0`, with and without `--tags`.
- **A first login user that stays:** start as a user with sudo who is neither root nor the admin user. The end must name that user.
  Log in as the admin user, run the command it prints, and see that the first user is refused on every port, gets
  no shell with Tailscale SSH, and that the next run does not mention it. Keep a session of the admin user open meanwhile.
- **The Tailscale address:** the same command with `root@<tailscale-ip>` on a Fleet host must end with "Done".
- **Preview:** `ansible-playbook -i hosts.yml machine.yml --check --diff` must reach the end on a new machine, on a finished one, and on
  one with Tailscale installed that has not joined or whose `tailscaled` is stopped. Only the finished one shows the rules of the firewall and Docker.
- **Names in the containers:** a Fleet host at a provider that Tailscale does not recognize, such as on Proxmox, in a tailnet
  without a global nameserver. Once with `systemd-resolved`, which shows the fault, and once without it. Both must end with "Done", and
  `getent hosts ghcr.io` must work in the `worker` container. DigitalOcean cannot show this fault: see "Role: fleet_app" in
  `docs/bootstrap.md`.
- **bash 3.2:** run `install.sh` with the bash from the `bash:3.2` image, which is what macOS has.
- **Questions:** wrap the command in `script -qec "..." transcript` and pipe the answers in, because the console
  password is only shown on a terminal.

Do refused-login checks last. `fail2ban` bans the tester for 30 minutes on both ports. A rebuild also ends that.

### Lockdown

5822 here is the default of `fleet_ssh_port`. Needs a new VM set up by the installer and joined to the tailnet, and a
second VM that has IPv6 to look from outside. Save checksums of `/etc/ufw` and `/etc/ssh`, with names, owners and modes,
before each test and compare them after it.

| Test | Expected |
|---|---|
| `install.sh --lockdown` | Confirmed. 22 and 5822 closed on IPv4 and IPv6 from outside. On the tailnet 5822 answers, and Tailscale SSH on 22 |
| The same again, then a normal installer run and a plain `ansible-playbook machine.yml` | `changed=0`, no restart, still closed |
| `tailscale down` as soon as the firewall rules are gone | Not confirmed, exit code 1. Opens by itself with the same checksums, and no `fleet_lockdown.fact` |
| `systemctl disable tailscaled` when `/var/lib/fleet/bootstrap/restart-requested` appears | The same |
| Kill `install.sh` after the role has applied everything | The same |
| A failing task between `sshd` and `firewall` in `apply.yml` | Undone at once |
| Every reason to refuse in `check.yml` | `changed=0`, same checksums, nothing armed |
| `fleet-restore-ssh` from a systemd unit, with every interface down | Public SSH is back after a restart, no fact, and a normal run keeps it open |
| `fleet_sshd_mode: off`, then a restart | `ssh.service` inactive and masked, `ssh.socket` inactive and disabled, also after a second restart. Tailscale SSH works. The undo brings SSH back |
| Cut the power (`echo b > /proc/sysrq-trigger`) as soon as `install.sh` prints "Confirmed" | Still locked down after the start, no undo armed |
| A rule for 5822 in `/etc/ufw/before6.rules` before `--lockdown`, also with `-i` and the public interface | Fails, names the rule, and is undone at once |
| The same rule in `before6.rules` or `before.rules` without a reload | Fails, and names the rule, the file with the line, and that the next start loads it. Without the check, a restart opens the port |
| On a closed machine: a jump to `ufw-user-limit-accept` in `user6.rules`, then a rule for IPv4 in the tab Firewall. A chain in quotes in `before.rules`, then `install.sh` again with something to change | Refused, nothing armed, and a second machine never gets an answer on 22 or the port of SSH, over IPv4 and IPv6 |
| The same lines, loaded by hand, then a change and a login that is cut off | The undo runs, and the job says that SSH is open to the internet, with the rule |
| `export DEFAULT_INPUT_POLICY=ACCEPT` in `/etc/default/ufw`, or a script of your own in `/etc/ufw/before.init` with the right to run | Refused, with the line. After `sudo fleet-rollback load` the script is known |
| A line for port 5822 in `user.rules`, a rule with a profile (`ufw allow OpenSSH` with a source), an older `openssh-server`, then `systemctl start apt-daily-upgrade.service` with nobody logged in | The package is updated, nothing is loaded, `journalctl -t fleet` names the line. Watch port 5822 from a second machine |
| A script in `after.init` that opens 5822 and then sleeps, and `kill -9` of `fleet-rollback load` during it | Port 5822 never answers from outside. The chain `fleet-load` is there until a `load` finds SSH closed without it. Poll every 1 to 2 milliseconds, because a gap while the rules are put back is that short |
| `IPV6=no` in `/etc/default/ufw`, `ufw reload`, then the role `firewall` | IPv6 is on again, and the role does not take the two rules for `lo` for another firewall. The same with `IPV6=yes` written back and not loaded, where `ufw status` and each change of a rule fail until the role has run `ufw reload` |
| A unit that runs `sshd -D -f /etc/ssh/second.conf` with `Port 2322`, enabled and not started | Fails, and names the unit and the port |
| A socket on 443 that starts `systemd-socket-proxyd 127.0.0.1:5822`, with 443 open in UFW | Fails and names 443. The page says "open, on port 443" |
| Debian: `ssh.service` off and `ssh.socket` on, then `--lockdown` and a restart | Confirmed. The socket listens on 5822 alone, also after the restart. `fleet-restore-ssh` brings 22 back |
| Fill `/` to 0 bytes before `--lockdown` | Refused, nothing changed |
| Fill `/` to 0 bytes with `tailscaled` stopped: after the undo is armed, while it runs, and before a restart | SSH answers on the public address by the deadline, and `last_run` says `restored` |
| `fleet-restore-ssh` with 0 bytes free | Public SSH is back |
| Change one byte below `/var/lib/fleet/rollback/saved/files`, then wait | SSH answers, nothing is deleted, `last_run` says `damaged` |
| The same with `ufw insert 1 deny proto tcp to any port 22,5822` | SSH answers for good, and Fleet's rules come first |
| The same with a `DROP` for these ports in `before.rules`, or `iptables -I INPUT ... -j REJECT` | SSH answers through the rules in memory, still armed, the rule is named. Done by itself once the rule is gone |
| `systemctl daemon-reload` every 10 seconds during the wait | Undone by the same deadline |
| Set the clock 2 hours ahead, and back | Undone at once, and by the same deadline |
| `ListenStream=443` in `/etc/systemd/system/ssh.socket.d/`, and `Port 443` in `sshd_config.d`, before `--lockdown` | Turned off and named, on every system |
| Kill `ufw-init start` in the middle of `ufw reload` | The guard stays, nothing new opens. `ufw --force enable` or a restart takes it down |
| `ENABLED=no` in `ufw.conf` with the rules loaded, then the firewall role | Changed, and `ENABLED=yes` again |
| `fleet_lockdown_reboot: false` | Confirmed without a restart |
| A container on `-p 8080:80` | Closed from outside on IPv4 and IPv6, open on the tailnet |

Trigger the sabotage from a unit started with `systemd-run`, because a login may be what the test cuts off.

**From the app,** with a Fleet host and a second one that Fleet set up. Look at the ports from a third place, and at IPv6
from the Fleet host:

| Test | Expected |
|---|---|
| A setup from a plain image | The step `lockdown` is confirmed, and the machine is active. 22 and 5822 closed on IPv4 and IPv6 |
| **Run again** on the finished job | "Nothing had to change". No restart, and the same moment in `fleet_lockdown.fact` |
| `sudo fleet-restore-ssh`, then `tailscale down` as soon as `fleet-rollback status` says `armed` | The job fails after the undo and says when it ran. 5822 answers on the public address |
| `docker kill` of the worker while the undo is armed | The job is interrupted, and its output says what the machine will do. Open again by itself. **Run again** waits for the undo and then closes it |
| `echo b > /proc/sysrq-trigger` while the role works | The job fails. The machine opens again after its start |
| **Turn off** the first login, then log in as that user on 5822 and through Tailscale SSH | Both refuse a shell. SFTP through Tailscale SSH still works. The admin user gets in |
| The same for a user with lingering, a service and a timer of its own, a crontab, an `at` job, a program started with `nohup`, a service of the machine with `User=`, and a container with the same user number | Only the last two still run, also during an SFTP session through Tailscale SSH, when `systemctl is-active user@<number>` says `failed`. The job names the service. The command that it prints brings the rest back, except the `nohup` program |
| The same for a second user with the number 0 | Refused, and the user is unchanged |
| The same with sudo of the admin user broken | The job fails and the user stays on |

### dokploy_panel, dokploy_remote and fleet_app

Needs a Fleet host with 4 GB and a second machine with 2 GB, both on the tailnet, with UFW, the `DOCKER-USER` rules
and Docker in place. IPv6 is polled from the second machine if the workstation has none. In `bootstrap/`:

```
ansible-playbook -i <inventory> central.yml --tags dokploy_panel,fleet_app
ansible-playbook -i <inventory> machine.yml --tags dokploy_remote
```

| Test | Expected |
|---|---|
| Before the first run: flush `DOCKER-USER` for IPv4, then only IPv6; put a `RETURN` before the drop rule; remove the saved rules; turn UFW off | Refused each time, `changed=0`. **Then restore the rules and see the role accept them.** A check that always refuses passes the first half |
| Poll 3000, 80, 443, 8443, 8444 and 8700 on the public addresses, from before the first run until after its end | Never open. Poll 22 too, as proof that the poll works |
| Run again | `changed=0`, same container start times |
| `docker service scale dokploy=0`, then run | `changed=0`, a note, same Swarm node and services |
| `docker service rm dokploy`, then run | Panel is back with its data, same Swarm node |
| `docker swarm leave --force`, then run | Refused, `changed=0` |
| Open `/` on port 8443, with and without a forged `Tailscale-User-Login` | 200 both times for the owner. 401 from a tagged machine |
| From a container on `dokploy-network`, open Fleet by container address, name, gateway and host address, with the owner's login in the header | No connection. A container on `fleet-private` connects and gets 401 |
| From a container on `dokploy-network` and on the default bridge: `ssh-keyscan` a server on the tailnet, on IPv4 and IPv6. Again after a restart of `tailscaled`, of Docker, of UFW and of the machine, and after `tailscale up` | No connection each time, and the drop rule in `iptables -t mangle -nvL fleet-tailnet` counts. From the machine itself it connects, as proof that the test works |
| On a log machine and on another one, from `dokploy-network`, the default bridge and a network of your own: open 9427 of the log machine and send a line to 5514. Again after a restart of `tailscaled`, of Docker, of UFW and of the machine | No answer, and the line is not in the log server. From both machines themselves 9427 answers 401 and the line arrives. Look for the line: `nc` says "sent" too early. After a restart look first that the log server runs, or "no answer" proves nothing |
| On the Fleet host the same from `web`, and with `NET_ADMIN` and a forged address of `fleet-worker` | No connection. From `worker` 22 and 9427 answer on IPv4, 5514 does not, and the exceptions in `fleet-tailnet` count |
| Restart both machines | All of the above still holds |
| Register the second machine through the API and read `server.validate` | Docker, Swarm, network, Traefik and tools present, with the versions of the role |


### Releases, updates and backups

The unit tests cover the decisions of the updater (`python3 -m unittest discover bootstrap/roles/fleet_app/tests`), and
`pnpm test:e2e` plays the updater while a browser watches. The rest needs a Fleet host and a registry.

**A test release differs from a real one in this:** a key pair signs it instead of the workflow's certificate, there is no
entry in Sigstore's public log, and the files come from a web server instead of GitHub. Set `fleet_releases_address`,
`fleet_release_list_address`, `fleet_image_name` and `fleet_release_public_key` in `/etc/fleet/bootstrap.yml`. Everything
else is the same code. Never sign a test with cosign's defaults, because that writes to the public log. Use
`--signing-config` with an empty configuration.

| Test | Expected |
|---|---|
| The button, with the page open | New version, the page connects again, every row is still there |
| A release whose migration deletes rows and that then does not start | Undone with the reason, all rows are back |
| Unsigned release, signed with another key, one byte changed, image without a signature, image changed in the registry | Refused, Fleet keeps running |
| In the request file: a path, `;` and `$()`, 1 MB, nothing, a link, a pipe, a folder | Ignored, nothing of it in the log, and the file is gone. A link to nothing starts nothing and stays |
| Go back | Old version and old rows |
| Restart the machine by force while the new version is watched | Undone at boot |
| `systemctl kill --kill-whom=all -s KILL fleet-updater`, and in another run `echo b > /proc/sysrq-trigger`, as soon as `update.json` says `starting` and a container of Fleet is missing or `created`. Many times, because the moment is short | Undone, both containers run, every row is there, `fleet status` ends with 0 |
| The same with the updater of 0.1.2, and the new one put in its place right before the cut. Only the old one leaves a container named `<hex>_fleet-*` during an update | The same |
| `docker stop fleet-worker-1`, then `systemctl restart fleet-updater` | `fleet status` names this command before, and ends with 0 after |
| `echo b > /proc/sysrq-trigger` as soon as `update.json` says `backing_up`, **without `sync` before it**, then the same update again | Installed. The images have their files: `find /app -type f -size 0` in them does not find nearly all of `/app`. With a `sync` in the test, a missing `os.sync()` in the updater is not noticed |
| The same during `docker pull` | The second try can fail. `docker image prune --all --force` repairs it |
| `fleet restore` | The rows of the backup, and a copy of what was there before |
| Role again | `changed=0` |
| `install.sh` from an older clone | Stops before "Copying bootstrap/". The checksums of `/usr/local/sbin/fleet`, `/etc/fleet/updater.json`, `state.json` and `/opt/fleet-bootstrap/source` are the same as before |
| The same with `--allow-downgrade`, tables unchanged | The older version runs with every row, and there is a `before-go-back` backup. Again without the option: `changed=0` |
| The same, when the newer version changed the tables | Undone, all rows are back. The command from the error, with a backup from before the update, then installs the older version |
| `install.sh --build`, twice | Second time `changed=0` |
| The same with `fleet_build: false` in `/etc/fleet/bootstrap.yml` and a changed commit | The new images run |
| Delete `/opt/fleet/compose.yaml`, then run | `changed=1`, the file is back, same container start times. Then `changed=0` |

`tests/integration/worker.test.ts` starts the real worker with `tests/fakeFreeSpace.mjs`, which makes up the free space.

**A full disk** needs a real machine too. Use a disposable one: Docker and the system also suffer.

- Fill it with `fallocate`, then with `dd` until not one byte fits. ext4 keeps 5 % for root, so filling it as an ordinary
  user is another case than filling it as root. Test both.
- The system frees some space during a restart. To have none when Docker starts, fill the disk in a service with
  `Before=fleet-reserve.service`.

| Test | Expected |
|---|---|
| Full while Fleet runs | Every page loads with the notice. Saving gives the plain message. After space is free, saving works and the containers were not restarted |
| Restart of the machine with a full disk | The same, from a copy of the database |
| Update, Go back, `fleet restore`, `fleet backup` on a full disk | Refused, the containers were not restarted |
| Full while a job sets up a machine, also during "Create your user" | Once there is space the job goes on, or it failed in plain words and **Run again** works. Fleet still gets into the machine, also when the worker was stopped meanwhile |
| Full in the middle of an update, several times and in each phase | Fleet runs, every row is there, and the same update works when there is space |

`scripts/test-bootstrap.sh debian:13` runs the roles that need no tailnet in a container with systemd. The container is
privileged, so run it on a disposable machine. GitHub Actions runs it for each supported system. To check the workflows:

```
docker run --rm --volume "$PWD:/repository:ro" --workdir /repository rhysd/actionlint:1.7.12
```

### fleet-audit on a VM

The unit tests did not find that UFW was reported as active after `ufw disable`, so repeat these on a real machine:

- Save the output, change one thing, and compare: `ufw disable`, a user in `sudo`, a key, a settings file for SSH that
  sorts before `00-fleet.conf`, a program on the public address, a container on `0.0.0.0`, a `nat` redirect, a folder in
  place of `authorized_keys`, Docker stopped.
- Put a different made-up word in each place that can hold a secret, such as a container's environment, a unit's command
  line, a sudo rule, a cron line, a key option and a private key pasted into `authorized_keys`. Then search the output for them.
- `strace -f -e trace=%file,%network fleet-audit` must open nothing but `/dev/null` and nameless files in `/dev/shm` for writing, and connect only to
  local sockets and to ports of the machine itself. On a Proxmox node `pvesh` also tries to make folders that are there already. The files below `/etc`, `/var/lib/apt`, `/var/lib/dpkg`, `/var/cache` and `/boot` must have the same times and sizes as before.
- Run it while another program holds the locks of apt, with Docker stopped and with `dockerd` paused (`pkill -STOP dockerd`, about 50 seconds), with thousands of packages, and on a full disk.
- On a machine set up with `central.yml`, replace the script with one that prints half a line and fails. After
  `systemctl start fleet-audit`, `latest.json` must be unchanged.
- **A damaged journal:** fill it with messages of the kernel (`iptables -j LOG` and packets to `127.0.0.9`), stop `systemd-journald` with its sockets, overwrite 4 KB in the middle of `system.journal`, and start it again.
  `journalctl` then stops there with code 0. `fleet-audit --section kernel` must find a new error behind it and show the time between in `gaps`.

### A benchmark on a VM

Only on a machine that does nothing else. Network tests use servers of other people: few runs, and a low limit.

- **Stopped halfway,** each time while `fio` runs: cancel the job, stop the worker, kill the worker, cut the connection, and kill the program on the machine. After at most 2 minutes there is no `fio` or `iperf3`, no `/run/fleet-benchmark`, the unit is inactive, `find /proc/[0-9]*/fd -lname '/var/lib/#*'` finds nothing, and `df` says what it said before.
- **The traffic limit:** compare `/proc/net/dev` before and after with the limit. Use `iperf3` servers on a second VM and `tc qdisc replace dev eth0 root tbf rate 1gbit burst 1m latency 50ms` on both for other speeds. Without it and with a limit of 2 GB the link of two VMs is too fast: no speed, the reason, and about 150 MB used for that location. Also once with `tc qdisc replace dev eth0 root netem delay 230ms limit 100000` on one VM: it must give a speed.
- **A part that fails:** `pkill -KILL -x fio` during one block size. The run is failed, names that size and keeps the others. After a restart during the test the reason is the restart.
- **Busy:** start `openssl speed -multi 4 -seconds 600 sha256` first. The run must be skipped with the load as the reason.
- **Against YABS,** with its options for disk and network only, never Geekbench: compare 4k and 64k. With large blocks two runs of YABS differ from each other by 40% on a virtual disk.
- **Two machines at once:** the second waits until the first has ended.

### The audit on a schedule

Done on 2026-12-31 with a virtual machine with Ubuntu 24.04 and the real worker. Repeat it after a change to `readMachine` or `auditAlone`:

1. Put the machine in a new database with a working row in `ssh_access`, start the worker, and give the machine its own row in `schedule` with 60 seconds.
2. A run succeeds, and `snapshot` has a row `fleet_audit`.
3. Stop the SSH server of the machine. The next run is `failed`, and `ssh_access`, `snapshot`, `system_details` and `machine` are as before.
4. Start it again. The next run succeeds without any help.

### A home behind a gateway

Three VMs with only outgoing internet are enough: the Fleet host, a gateway, and a machine without Tailscale. A tunnel (VXLAN with fixed source ports, or UFW drops the answers) between the last two, with a bridge on each, is the
home network. A router is a network namespace on the bridge of the gateway. A second gateway, with the same range on a bridge of its own and a namespace with its own `sshd`, is the second home.

- **Never let Fleet ask the real public address of the test network.** Put a `tailscale` in `/usr/local/bin` of each gateway that answers `netcheck` with an address that one of the VMs holds, and passes on everything else.
- **Capture on the Fleet host during all of it:** `tcpdump -i any tcp and net <range of the home>` must stay empty. Without `tcp`, the probes of `tailscaled` itself show up when the gateway is off.
- Compare the fingerprint on the page with `ssh-keygen -lf` on the machine itself, in both homes.
- Stop `tailscaled` on the gateway during "Update the system". The job must name the gateway, and **Run again** must finish it.
- Make a new host key on the machine behind the gateway. The next check must refuse it before the login.
- The switch of the test node was not touched. A test with a real router is still open.

### A TrueNAS system

The installer of the ISO has no answer file: send its keys with `qm monitor` (`sendkey`). 8 GB of RAM, a disk of 20 GB for the system and pairs of 4 GB with serial numbers of their own (`serial=DATA1`). Everything after that goes over the API.

- `pool.offline` on one disk of a mirror, then `pool.online`. There must be a warning and no message. Take both disks of another mirror away: that is critical, with one message.
- For Pulse: run it on another machine, connect TrueNAS there with "TLS fingerprint" and "Skip TLS verification", then stop TrueNAS. The tab must keep the data and call it old.
- Delete the key in use, and look at the page: the text, and the pools from before.
- The setup with a temporary key needs a pool for apps, a Pulse on another machine that may reach `tag:server`, and a real tailnet. Compare users, groups, keys, apps and services before and after. Then stop the worker with `kill -9`, cancel, revoke the key and turn TrueNAS off in each step. After each, ask TrueNAS for the key, and search the data folder and the log of the worker for it.
- The logs need two log servers. Do it with none, one and two servers of your own in TrueNAS: yours must be the same afterwards. Cancel, kill the worker and cut the power in the step `truenas_logs`. About 20 logins in a minute are refused, so wait a minute between two runs.
- Send a line of 1 MB and one that never ends to port 5514 **from a test machine.** Look which program ends, and how often. Log in to TrueNAS meanwhile, and look for the ID of that session on the log server.
- Behind a gateway: `AllowTcpForwarding no` in its `sshd`, then the gateway off. Each must be named, and not TrueNAS.

### Uptime monitors on real machines

Four VMs: the Fleet host with the images of `web` and `worker`, two places, and a target that is only a `python3 -m http.server`. Private addresses are refused as targets, so give the VMs a second address from a public range that is no longer used, so that no other machine can be asked by mistake. Then, with a receiver of your own on one of the VMs for the messages (not a public service: a message can hold the names of your machines):

- Save `dpkg-query -W` of every VM before, and compare at the end. Ubuntu updates itself meanwhile: `/var/log/apt/history.log` says who installed what.
- Stop the service, and start it again. One message each, the first within 3 minutes.
- A page with 500, a redirect to `http://169.254.169.254/`, a certificate that nobody signed: all down, and the target of the redirect is never asked.
- Open the port of a monitor that expects it closed.
- Drop the packets of one place at the target: `partial`. Then drop those of the Fleet host at that place: its results are `unknown` and the state follows the others. No message in either case.
- Stop a website behind a redirect that only the Fleet host checks. The message must come.
- Take Fleet's key from a place and end its SSH sessions, then stop the service: one refused login in the log of the place, one event, and the message comes.
- Give the VMs IPv6 addresses from `2001:db8::/64` and the name server an AAAA. Stop the website over IPv6, then let the name server give no answer for the AAAA only, then an error, then take the login from the place: one message, and the outage stays open. Let it say that there is no AAAA: it is over.
- Drop port 53 on two places: both `unknown`, and no message. Let the name server of the target answer with an error: down.
- Make a machine with two monitors and a port that should be closed vanish: one message.
- 200 monitors that hang, from two places: all `down` after two rounds, none `partial`. Look at the memory of the worker and the places meanwhile.
- Stop both containers and ask the API of healthchecks.io for the state of the check.

### Logs on real machines

`tests/unit/logServers.test.ts` plays the log servers and the machine. What only shows on real machines, with two log machines and one that sends:

1. Write numbered lines with a name for the run, such as `echo "run=a n=17"`, slowly and in bursts, in a container and in a service.
2. Stop `fleet-log-gateway` and `fleet-log-store` of one log server for 30 minutes, start them, and wait until `vlagent_remotewrite_pending_data_bytes` is 0: `sudo curl -s --unix-socket /run/vlagent/http.sock http://vlagent/metrics`.
3. Compare the **set of numbers** on both servers, not how many lines there are: after a crash some arrive twice.

- **Write fewer than 10,000 lines in 30 seconds from one service or login,** or journald refuses some before they can be sent. `journalctl _TRANSPORT=driver` says how many.
- Repeat it with the log machine turned off, with `systemctl kill -s KILL vlagent` **more than a minute after the server went away**, and with a restart of the machine that sends. A kill in the first minute does not show the worst case. A log machine whose power is cut misses its last seconds (`KNOWN_ISSUES.md` 530).
- Done on 2027-01-01 with the final role, an app machine and the Fleet host, 5 lines a second and 3,000 at once every 90 seconds, each from a container and a service, about 124,000 lines each. One log server was stopped for 30 minutes. In between `vlagent` was killed on one sender and the other was restarted. Then the other log server lost its power for 95 seconds: 32 lines of one service were missing on it a minute later. 15 minutes later nothing was missing on either, and about half of all lines were there twice.
- **Restart a machine that sends, and fill its disk once, before you compare.** Both found faults that a longer outage did not: an upload that could not read its place after a restart of the machine, and a journal that stayed in memory after the disk had space again.
- **Both log machines without power at once** (`qm stop`, 2 seconds apart, while a machine writes 50 lines a second). Compare right after they are back, and again after the next two looks of `fleet-log-sign`. Done on 2027-01-01: 234 of 6,000 lines were on neither, and then none was missing on either.
- **A journal that deletes lines that were not sent:** `SystemMaxUse=40M` and `RateLimitBurst=0` for journald, stop `vlagent`, write 150,000 lines, start it. `journal_gap_at` in the state must be from that moment. Done: about 110,000 were gone, and it was told a second later.
- **A clock that is 3 days ahead** on the sender, without time synchronisation. `clock_ahead_seconds` must be in the state, and the lines are on no server. Then 1 hour back, 2 hours ahead and 30 days ahead between two runs of the role, with a changed unit: it must restart what runs with old files.
- **On a log machine with the log server stopped,** try as `nobody` to listen on 9427 and 9428. Both must say "Address already in use". 5514 is free (`KNOWN_ISSUES.md` 543).
- **Lines from the future, on a log machine:** set `-retention.maxDiskSpaceUsageBytes=300000000` in a drop-in, send 1,200 MB dated tomorrow and 1,200 MB dated 1.9 days ahead with the token for sending, then 300 lines of now. All 300 must be stored, and `partitions` has nothing later than tomorrow. Then set `-futureRetention=2d` in the drop-in and repeat: the 300 are missing, and within two looks Fleet has one critical finding and one message. Remove the drop-in and restart: new lines are stored.
- **A log server that comes and goes:** stop and start `fleet-log-store` every 20 seconds for more than an hour, and stop `vlagent` on a machine that sends. With a second log server the machine is found after 15 to 20 minutes. With none, its check is unknown with the reason. Either way there is one message about the log server.
- **Tailscale that comes late:** `ExecStartPre=/bin/sleep 25` for `tailscaled`, five restarts, while another machine dials the public address all the time. Dial 5822 too, to see that the address answers at all. Done: 379 rounds, and only 5822 answered.
- For a full buffer: `-e '{"logs_buffer": 536871040}'` and a run of lines of 8 KB. The missing numbers must be the lowest ones that were written during the outage.

### SFTP storage

On a test machine, a second `sshd` on another port with `ChrootDirectory` and `internal-sftp -l DEBUG3`: one user with `-R`, one without, one with Fleet's key. The storage is a small disk in a file, mounted with `-o loop`. The log of a locked-in login comes only when `/dev/log` is there: mount `/run/systemd/journal/dev-log` onto `dev/log` in the folder.

- List all files with sizes, times and SHA-256 before and after, also for the login that can write. Both lists must be the same, and the log must have only `opendir`, `readdir`, `close` and `statvfs`.
- Put names with line breaks, quotes, `$(...)`, a dash at the start and bytes that are no text there.
- Another password: one line "Failed password", and no second one from any task. New host keys: the log must end before a login was tried.
- `fallocate` until it is over 85% full, and `touch -d` for an old file.
- A server without `statvfs`: a few lines with Paramiko.
- A hostile one with Paramiko: greetings with the words of `ssh` and a login that is refused or cut off; standard error without an end; 200,000 names of 1,000 bytes on four storages at once, with the memory of the worker; folders called `constructor` and `__proto__`.
- Set `PerSourcePenalties no` in that `sshd` for tests with many logins, or it hangs up before some of them.

### A Proxmox node

A droplet with Debian 13 can become one: 8 GB of RAM, the packages `proxmox-ve`, `postfix`, `open-iscsi` and `chrony` from the
`pve-no-subscription` repository, a restart into Proxmox's kernel, and a bridge `vmbr0` over `eth0` with the public addresses. Containers run there, and
virtual machines only without KVM. Then make it like a fresh installation: no sudo, root with a password, and the enterprise repositories on.
Add a second bridge with NAT and a container behind it, **with "Firewall" ticked on its network card**.

- **The undo needs three tests:** rules that cut the tailnet; Ansible killed after "Turn the firewall on" and before the confirm; and both, with a power cycle
  in between. A rule that drops `tailscale0` does nothing by itself, because Tailscale accepts its traffic first. Run `tailscale set --netfilter-mode=off` for the test.
- **Do them also on a node that has the firewall files already,** for example after `pvesh set /cluster/firewall/options --enable 0`. A fresh node has none, and
  the undo then only deletes. That hid a fault once.
- **One role during the change of another:** `fleet-rollback arm 6 proxmox_firewall`, change `cluster.fw`, then run the role `proxmox_ssh`. `status` keeps its `saved_at` and `armed_by`.
- Look from outside over IPv4 and IPv6, and from the container to the internet, before and after.
- Compare `pveversion`, `uptime -s`, and the checksums of `/etc/ssh/sshd_config`, `/etc/hosts` and `/etc/hostname`.
- **First show that a new port answers:** start a TCP and a UDP listener on ports that no rule names, and ask them from another machine on the public bridge
  before and after, over IPv4 and IPv6. The other machine must be in the network of the node's own address, because Proxmox lets that one in by itself.
- **From a guest on the private bridge:** an address by DHCP and a name from a `dnsmasq` on the node, a ping to the node, and the internet.
- **The order counts, and only the kernel shows it:** look at `PVEFW-HOST-IN` in `iptables-save` and `ip6tables-save`, not at the files.
- Do it on a fresh node and on one with the rules of an earlier version.
- `machine.yml`, `central.yml` and each of their unsafe roles alone must stop with `changed=0`.
- **Another file wins over Fleet's SSH settings:** `PasswordAuthentication yes` in `00-a.conf`, a `Match User root` block at the end of
  `sshd_config`, and no `Include` line. Each time `proxmox_ssh` must undo its change and name the line, or the missing `Include`.
- UFW on the other machine limits new SSH connections, so ask all its ports in one login.

### Fix it and the rules of the owner

On a machine that is set up and locked down, for each system. Look at `fleet-remove-access status` and `fleet-rollback status` between the steps.

| Do | Expect |
|---|---|
| `ufw disable`. An SSH server on another public port. `useradd` with sudo. A key in the file of the admin user. `docker run -p` | Found by the next check. **Fix it** shows the exact change, and the check after it is clean |
| Add a rule, and `tailscale down` as soon as it is there | The rule is gone within 5 minutes, and the job says that the machine has undone the change |
| The same with a restart instead | The undo runs after the start. When Fleet gets in before that, the change is confirmed |
| Kill the worker before and after the confirmation, then **Run again** | It waits for the undo, or finds that it was right already |
| Refuse port 5822, or open 22, in the form | Refused in the preview, nothing changed |
| Lock the admin user, take out Fleet's own key there, stop a container of Swarm, of Dokploy or one with `--rm` | Refused |
| A comment such as `x"; touch /tmp/owned $(touch /tmp/owned) {{ 7*7 }}` on a rule or key | Shown as it is, and `/tmp/owned` does not exist |
| A container that publishes an SSH server, and `ExecStart=/usr/sbin/sshd -D -p 2300` in a unit of its own, both let in by UFW | Fix it stops the container and the unit. Docker goes on |
| `ufw allow 4444/tcp comment 'fleet owner'` by hand, then another rule in Fleet | 4444 is a finding |
| Each role twice | `changed=0` the second time |

### Tailscale, firewall, Docker and the undo

There is no script for these in the repository. Run the roles from a workstation, then check by hand from outside:

```
ansible-playbook -i <inventory> bootstrap/machine.yml --tags tailscale,firewall,docker -e fleet_name=atlas
```

A useful test covers all of this:

- **First show that the test can fail.** With UFW off, a plain listener on a high port must answer from outside.
  Otherwise a provider's firewall may be hiding the result.
- Publish containers on `0.0.0.0` and `[::]`, on the default network **and** on one made with
  `docker network create --ipv6`. They take different paths. See "Published container ports" in `docs/security.md`.
- Probe IPv4 and IPv6 from outside, and the tailnet address, with `fleet_roles` as `[]` and as `[app]`. Repeat after
  `ufw reload`, after `systemctl restart docker` and after a restart of the machine.
- For the undo: arm it, delete the SSH rules, stop `tailscaled` and wait. Repeat with a restart in between.
- **With a run that is stuck:** the same, then `fleet-rollback extend 2 &`, and `kill -STOP` it as soon as `flock -n /run/fleet-rollback.lock true` fails.
  SSH answers by the deadline. Also with a program that keeps `/run/ufw.lock` (`lockf`), and on a Proxmox node `/run/xtables.lock` (`flock`).
- Without a second machine that has IPv6, a network namespace joined to the machine by a `veth` pair can stand in for
  an outside IPv6 client. It passes the same rules, but does not test the provider's network.
- Run the role in both ways: from another machine, and on the machine itself with `-c local`. They confirm differently.
