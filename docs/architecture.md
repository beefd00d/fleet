# Fleet: Architecture

| | |
|---|---|
| Version | 0.4.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 19:57 CST |

`bootstrap/` stands alone and is described in `docs/bootstrap.md`. This file is about the web app.

## Processes

| Process | Does | Start |
|---|---|---|
| `web` | Backs up and migrates the database, then serves pages, server functions and `/healthz` | `src/web/main.ts` |
| `worker` | Runs the scheduled tasks, and takes jobs from the `job` table, one at a time. Knows no job types yet | `src/worker/main.ts` |

`src/web/database.ts` is a command in the `web` image. The updater on the machine runs it to back up and restore.

They share the SQLite file in `FLEET_DATA_DIRECTORY` and talk only through it. The worker waits until `web` has
applied every migration that the worker's own version knows.

## Data flow

```
browser -> Tailscale Serve -> web -> middleware: signed in? same site? -> loader or server function -> SQLite
worker  -> claims a queued job in SQLite -> runs its handler -> writes the result back
worker  -> a schedule is due -> runs the task in scheduledTasks.ts -> writes a schedule_run
```

A page's loader puts its data into TanStack Query on the server. The browser receives finished HTML plus that data, and
continues from it without asking again.

## Updating Fleet

```
Settings > Updates -> startUpdate: no job running? -> setting fleet_update -> file request/version
fleet-updater on the machine -> checks, replaces both containers -> status/update.json
worker (old or new) -> settleUpdate: is there a result? -> clears fleet_update, writes an event
```

- While `fleet_update` says that an update is running, `claimJob` returns nothing and no scheduled task starts.
- The page asks `/update-progress` every second, also while Fleet is away. This is a route and not a server function,
  because it is asked by the old page and answered by the new version. **Keep its address and the names of its fields.**
- The updater is outside the app: `bootstrap/roles/fleet_app/files/fleet`. The two share only files, whose format is in
  `src/shared/updates.ts`. The app must also read what an older updater writes.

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
| `guides/` | Guides as Markdown, with lines about version and testing on top. The build puts them into the pages that use them | Yes |
| `drizzle/` | Migrations | |
| `scripts/` | Development and build tools, not in the images | |
| `docker/` | One Dockerfile per process | |

Two checks keep server code out of the browser. The build refuses an import of a server folder from browser code.
Then `scripts/check-browser-files.ts` searches the finished files for the names of all settings and a few other words
(`scripts/findForbiddenText.ts`). It finds names, not values, so a value copied into browser code by hand goes unseen.
Vite copies every variable that starts with `VITE_` into browser code: never give a secret such a name.

## Screens

| Address | Route | Made of |
|---|---|---|
| `/` | `index.tsx` | `machines/SummaryStrip`, `machines/MachineTable` with `MachineCards` and `MachineFilters` |
| `/machines/new` | `machines.new.tsx` | `machines/AddMachine`: machine, location, name. Saves nothing before the last step |
| `/machines/<id>` | `machines.$machineId.tsx` | `machines/MachinePage`: order card while it waits for an address, then the tabs |
| `/setup` | `setup.tsx` | `setup/SetupChecklist`, with one form for each part |

- **Search and filters are in the address of the dashboard**, so they survive going back and can be a bookmark.
- **Every change answers with a `ChangeResult`.** `common/useChange` runs it, shows the problem or a message, and loads
  the data of the page again.
- **A change of a machine is confirmed.** The owner sees old and new values. The form keeps the machine as it was when the
  drawer opened and sends that `updatedAt`, and the server refuses when the machine has changed since. The list of
  reserved names works alike.
- **The server checks everything again**, also the identifier that the owner saw: `src/server/machines/labelRules.ts`.
- **Names, identifiers and locations** come only through `src/functions/namingContract.ts`. Behind it is a stand-in with a
  few example words and networks (`src/server/locations/namingStandIn.ts`).
- **The machine that Fleet runs on** is registered from what the installer passes on: settings that start with
  `FLEET_CENTRAL_`, and `latest.json` of fleet-audit in `FLEET_AUDIT_DIRECTORY`. All are optional. Without them the owner
  types the name and adds addresses later.

## How to add

**A page.** Create `src/routes/<path>.tsx` with `createFileRoute`, load its data in `loader` as `src/routes/index.tsx`
does, and add it to the navigation in `AppShell.tsx`. Put what it shows in `src/components/<subject>/`. `pnpm dev` and `pnpm build` write the route tree. Commit it. It is
signed in by itself.

**A server function.** Put the query in `src/server/<subject>/` and a `createServerFn` in `src/functions/<subject>.ts`.
Always call `.validator()` with a Zod schema, or `noInputSchema` when there is no input: a test fails without it. Use
`GET` to read and `POST` to change. Return only the columns the page needs, because all of it goes to the browser. A thrown
error goes to the log and the browser gets a general message, so return what the owner must read as a value.

**A field that the owner edits.** Add it to `machineDetailsSchema` and to `descriptions` in `src/shared/machineChanges.ts`,
which names it in the form, the question and the event. Then add it to `readDetails` and `EditMachine.tsx`.

**A part of the first-run setup.** Add it to `setupItems` in `src/shared/setup.ts`, say in `readSetup.ts` when it is done,
and give it a form in `SetupChecklist.tsx`.

**A guide.** Add a file to `guides/` with the lines that `readGuide.ts` expects. Leave `tested` empty until somebody has
followed it: the page then says so.

**An address for programs, or a stream.** A route with `server.handlers`, as in `src/routes/healthz.ts`. Validate its
input with Zod by hand. The test for server functions does not see it.

**A table or column.** Change `src/server/database/schema/`, run `pnpm db:generate --name <what_changed>`, read the SQL,
and update `docs/data-model.md`. See "Migrations" there before two branches do this at once.

**A job type.** Add a handler to `src/worker/jobHandlers.ts`. A type without a handler stays queued.

**A scheduled task.** Add its first schedule to `src/server/schedules/schedules.ts` and the task to
`src/worker/scheduledTasks.ts`. It runs in the same loop as jobs, so it must be short. It must be safe to run twice.

**A setting from the environment.** Add it to `src/server/settings.ts`, `.env.example` and, for the machine,
`bootstrap/roles/fleet_app/files/compose.yaml`. Give it a default there: see "Making a release" in `docs/operations.md`. Its name is then also searched
for in the browser files.

## Things that surprise

- **Middleware refuses by throwing a response.** The browser treats a returned one as the result of the function.
- **`src/start.ts` replaces the defaults of TanStack Start**, including its check for requests from other sites. That is
  why `crossSiteMiddleware` is listed there.
- **Tailwind and Ant Design share one set of colors.** `src/theme/theme.ts` sets the tokens, Ant Design turns them into
  CSS variables, and `styles.css` hands those to Tailwind. Set a color in one place only: the theme.
- **Styles are in layers**, and Tailwind's utilities come last, so `className` wins over Ant Design without `!important`.
  The order is in the first line of `styles.css`. Pro Components have a layer of their own, `antd-pro`. A layer that is
  missing there comes last and wins over everything.
- **The server cannot know the width of the screen.** A list that is a table on a computer and cards on a phone renders
  both, and CSS hides one. ProLayout decides in the browser instead, so `styles.css` hides its menu on phones until then.
- **The server waits for the whole page** (`src/server/renderPage.tsx`). Fields of Pro Components load their code on first
  use, and `renderToString` would leave them out.
- **Give every form a `name`.** Without one Pro Components makes a random id, and the browser complains that the page
  differs from what the server sent.
- **Never read `localStorage` while rendering**, for the same reason. ProTable does when it stores the columns itself, so
  `useColumnChoice.ts` does it after the first picture.
- **Give a form with fields that can be emptied `omitNil={false}`.** Pro Components otherwise leaves them out, and the old
  value stays.
- **The address of the page changes too late to be the value of a text field.** `useSearchText.ts` keeps the text itself.
- **An error set with `setFields` stays** until something clears it. `EditMachine.tsx` does that when a field changes.
- **`BlockList` of Node takes `::ffff:0:0/96` as every IPv4 address.** See `addressScope.ts`.
- **Light or dark comes from a cookie.** On the first visit the server guesses light. A script saves the right one and
  loads the page once more before anything is painted.
- **Pro Components speak Chinese** without the locale set in `ThemeProvider.tsx`.
- **Only `better-sqlite3` is installed in the images.** Everything else is bundled, so other packages belong in
  `devDependencies`. A package with native code must be added to `dependencies`, to `installedPackages` in
  `vite.config.ts` and to `external` in `scripts/build-processes.mjs`.
