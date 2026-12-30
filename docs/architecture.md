# Fleet: Architecture

| | |
|---|---|
| Version | 0.3.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 19:21 CST |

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
| `drizzle/` | Migrations | |
| `scripts/` | Development and build tools, not in the images | |
| `docker/` | One Dockerfile per process | |

Two checks keep server code out of the browser. The build refuses an import of a server folder from browser code.
Then `scripts/check-browser-files.ts` searches the finished files for the names of all settings and a few other words
(`scripts/findForbiddenText.ts`). It finds names, not values, so a value copied into browser code by hand goes unseen.
Vite copies every variable that starts with `VITE_` into browser code: never give a secret such a name.

## How to add

**A page.** Create `src/routes/<path>.tsx` with `createFileRoute`, load its data in `loader` as `src/routes/index.tsx`
does, and add it to the navigation in `AppShell.tsx`. `pnpm dev` and `pnpm build` write the route tree. Commit it. It is
signed in by itself.

**A server function.** Put the query in `src/server/<subject>/` and a `createServerFn` in `src/functions/<subject>.ts`.
Always call `.validator()` with a Zod schema, or `noInputSchema` when there is no input: a test fails without it. Use
`GET` to read and `POST` to change. Return only the columns the page needs, because all of it goes to the browser. A thrown
error goes to the log and the browser gets a general message, so return what the owner must read as a value.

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
  The order is in the first line of `styles.css`.
- **The server cannot know the width of the screen.** A list that is a table on a computer and cards on a phone renders
  both, and CSS hides one. ProLayout decides in the browser instead, so `styles.css` hides its menu on phones until then.
- **Light or dark comes from a cookie.** On the first visit the server guesses light. A script saves the right one and
  loads the page once more before anything is painted.
- **Pro Components speak Chinese** without the locale set in `ThemeProvider.tsx`.
- **Only `better-sqlite3` is installed in the images.** Everything else is bundled, so other packages belong in
  `devDependencies`. A package with native code must be added to `dependencies`, to `installedPackages` in
  `vite.config.ts` and to `external` in `scripts/build-processes.mjs`.
