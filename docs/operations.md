# Fleet: Operations

| | |
|---|---|
| Version | 0.6.2 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 21:43 CST |

How `bootstrap/` works is in `docs/bootstrap.md`, and why the update button is safe in `docs/security.md`.

## The `fleet` command

On the central machine, with `sudo`:

| Command | Does |
|---|---|
| `fleet status` | Version, containers, last backup, last change of the version, and problems. Exit code 1 when there is one |
| `fleet backup` | Makes a backup now |
| `fleet restore <file>` | Goes back to a backup |

`journalctl -u fleet-updater` has every update, also refused ones. `docker compose --project-directory /opt/fleet logs`
has the app's log.

## Updating

Fleet looks for a new release once a day. **Settings > Updates** shows what changed. **Update Fleet** then:

1. stops new jobs and scheduled tasks. The button is not there while a job is running.
2. downloads the release and checks its signatures. Until here Fleet keeps running, and a refusal changes nothing.
3. stops Fleet, makes a backup, starts the new version and watches it for 2 minutes.
4. puts back the old version **and the backup** when that fails, and says why on the page.

Fleet is away for a few seconds. The page connects again by itself.

A release marked **Also changes this machine's setup** needs one more step, from your clone of Fleet on the workstation:

```
git pull && ./bootstrap/install.sh root@<ip>
```

**Without the button,** the same command works: it installs the release named in `bootstrap/VERSION` if that is newer. It
never installs an older one.

## Going back

**Go back** on the same page returns to the version from before, for 7 days after an update. The database goes back too,
so what was changed in Fleet since the update is lost. A backup of that is made first, as `before-go-back-<time>.sqlite`.
There is one step back only, and none after `--build`.

## Backups

Everything is in `/var/lib/fleet/app/data` on the machine (`/data` in the containers): `fleet.sqlite`, `backups/`, and
`dbip-city-lite.mmdb`, which is not in the backups. The worker downloads it again when it is missing.

| File name starts with | Made |
|---|---|
| `scheduled` | Every night at 02:30, in the timezone of the settings |
| `manual` | With **Back up now** in Settings > Backups, or `sudo fleet backup` |
| `before-update`, `before-go-back`, `before-restore` | By the updater, after Fleet has stopped |
| `before-undo` | By the updater, before it undoes a change that was cut off. Has what was saved since then |
| `damaged` | Instead of the one before a restore or undo, when the database cannot be read. For a rescue by hand, `fleet restore` refuses it |
| `before-migration` | By `web`, before it changes the tables of an older database |

- Every copy is made with SQLite's own backup and checked. Never copy `fleet.sqlite` alone while Fleet runs: the newest
  changes are in `fleet.sqlite-wal`.
- **Copies older than 14 days are removed after the nightly backup,** and only after it worked. Other files in the folder
  stay.
- **They are on the same disk as Fleet.** They help after a mistake or a bad update, not after a lost disk. Point restic
  at `/var/lib/fleet/app/data/backups`.
- A backup that was missed while the machine was off is made when Fleet starts.

### Restoring

```
sudo ls /var/lib/fleet/app/data/backups
sudo fleet restore scheduled-2026-12-29T08-30-00.000Z.sqlite
```

Fleet stops, saves the present database, checks the backup and starts with it. If Fleet does not work with it, that is
undone. A backup from an older version is migrated at the start. One from a newer version does not start, and is undone.

**A copy from elsewhere,** such as from restic: put it into that folder under a name of the form above, owned by user 1000
(`sudo chown 1000:1000`), then restore it.

**On a new machine:** install Fleet there first, then do the same. This has not been tested as a whole. The spec's
`install.sh --restore` does not exist yet.

## When something is wrong

| Seen | Meaning |
|---|---|
| "The updater on the machine did not react" | `systemctl status fleet-updater.path`. Run `install.sh` again to repair it |
| "The signature ... was not accepted" | The release was not made by the repository's release workflow, or was changed. **Do not work around it** |
| "This release needs changes to the machine's setup first" | It has a setting this machine does not know. Run `install.sh` from a new clone |
| "is for another version, repository or version of the updater" | The updater is too old for it, or the wrong repository. The same |
| "does not keep running", "was not healthy" | The new version fails. The page has the last error from its log. Fleet runs the old version |
| "Putting back ... failed too" | Fleet was not healthy in time with the old version either. `sudo fleet status`, then the log of `web`. The old version and its data are back, so restore another backup or install a release with the fix. If putting them back was itself what failed, such as on a full disk, repair that and run `sudo systemctl restart fleet-updater` |
| The machine lost power during an update | Nothing to do. The updater undoes it at the next start. During the download nothing had changed yet, so the page only says that it was cut off, and you can try again |
| "its backup ... is gone", or "Putting back ... failed too: ... The backup ... is damaged" | The change that was cut off cannot be undone with its own backup, and every other command stops there. Choose another: `sudo fleet restore <file>`. It puts back the old version with that one. What was in Fleet is saved first as `before-undo` |
| The updater was killed during an update, such as when memory ran out | Nothing to do. It starts again after 30 seconds and undoes the update. When `install.sh` was killed instead, run it again |
| "A job is running" from `install.sh` or `fleet restore` | Wait for the job. Stopping Fleet would cut it off. If the job hangs: `docker compose --project-directory /opt/fleet stop worker`, then try again |
| `Settings are missing or wrong` in the log | Names the setting, never its value. See `.env.example` |
| `migrations were skipped` | The new version has a migration dated before one that is applied. A mistake in the release |
| `rows that refer to missing rows` | The database is damaged. Restore a backup |
| `A server function failed` | Has the reason that the browser does not show |
| `Refused a request`, `untrusted_proxy` | The request did not come through Tailscale Serve, or `FLEET_TRUSTED_PROXIES` is wrong |
| `The location database cannot be used` | "Detected from IP" does not work, and locations are chosen by hand. Look for `could not be downloaded` in the log of `worker` |
| Nothing after the start of `worker` | It waits for `web` to create or migrate the database |

**Do not edit `/opt/fleet/compose.yaml` or `/opt/fleet/.env`.** Each update replaces both. Settings are in
`/etc/fleet/bootstrap.yml` and take effect with the next run of `install.sh`.

## Making a release

1. Write `releases/X.Y.Z.md` with the headings `## What changed` and `## To do by hand`, and one line
   `Machine setup: changed` or `Machine setup: unchanged`. It is `changed` when anything in `bootstrap/` must run again on
   existing machines. The owner reads this text in Fleet, so write it in plain language.
2. Set the version in `package.json` and in `bootstrap/VERSION`. A test compares them.
3. `node scripts/release.mjs check vX.Y.Z`, merge to `master`, then push the tag `vX.Y.Z`.

`.github/workflows/release.yml` tests, builds, signs and publishes it. The release appears last, with its files, so Fleet
never sees half of one. **Never move a tag or replace a file of a release:** delete it and use the next number.

- A new setting in `compose.yaml` that has no default stops the button on every existing machine, on purpose. Give it a
  default, or mark the release with `Machine setup: changed` and expect owners to run `install.sh` first.
- Change `RELEASE_FORMAT` in the `fleet` program and `releaseFormat` in `scripts/release.mjs` together. Older updaters
  then refuse such a release.

## Opening Fleet and the Dokploy panel

From a device on the tailnet, with the central machine's own name:

| What | Address |
|---|---|
| Fleet | `https://atlas.<tailnet>.ts.net:8443` |
| Dokploy panel | `https://atlas.<tailnet>.ts.net:8444` |

With HTTPS off for the tailnet, both are `http://` on the same ports. Turn it on at
`https://login.tailscale.com/admin/dns`, then run the `dokploy_panel` and `fleet_app` roles again.

**Create the Dokploy admin account right after the installation.** Until then, any device that the Tailscale policy
lets through to the machine can do it. The panel also answers on port 3000 over the tailnet.

`tailscale serve status` on the machine shows what is published.

## Closing public SSH

From the workstation that set the machine up, on the tailnet:

```
./bootstrap/install.sh --lockdown atlas
```

It asks nothing, takes about 2 minutes and restarts the machine once. For a machine in use, set
`fleet_lockdown_reboot: false` in `/etc/fleet/bootstrap.yml` on it first. Afterwards:

| Way in | Command |
|---|---|
| Tailscale SSH | `ssh alex@atlas` |
| Normal SSH server, with your key | `ssh -p 5822 alex@atlas` |

## Locked out

**During a lockdown:** wait. The machine opens public SSH again by itself 5 minutes after the change, or after its
restart. Then log in as before, with `ssh -p 5822 alex@<ip>`.

**Later, when Tailscale does not work:** open the provider's console, log in as your user with the console password, and
run:

```
sudo fleet-restore-ssh
```

It needs no network. SSH answers on the public address again, on 22 and 5822, with your key. The firewall is as it was
before the first lockdown, so UFW rules added since then are gone. Repair Tailscale, then run `--lockdown` again.

Without a console password, start the machine in the provider's rescue system and set one for your user. **Set it
before you need it:** `sudo passwd <user>`. The installer shows one only once.

## New connections fail after a firewall reload

If `ufw reload` was cut off, a guard keeps the machine closed: no new connections from the internet, except SSH before
lockdown. The tailnet still works. Log in over it and load the rules again:

```
sudo ufw --force enable && sudo ufw reload
```

Do this before the next restart. UFW can be marked as off at that point, and the machine would then start with every
port open. Running the setup again does the same.

## Never do this on a machine with Dokploy

- **Do not run Dokploy's install script**, `curl ... dokploy.com/install.sh | sh`, not even to repair or update.
  It removes the Docker Swarm first, and with it Dokploy's services and secrets.
- **Do not run `docker swarm leave`.** The same happens.

To repair Dokploy, run the role: `--tags dokploy_panel`. It creates what is missing and changes nothing else.

## Dokploy is stopped

`sudo docker service ls` shows `0/0` when it was stopped on purpose. The role does not start it again:

```
sudo docker service scale dokploy-postgres=1 dokploy=1
```

## Updating Dokploy

The role does not update an installed Dokploy. It only says that the version differs. Nothing in Fleet has tested an
update yet. Use the panel's own update button, after a backup of its database.

## Dokploy lost its Swarm

The role stops with this message when the volume `dokploy-postgres` exists but the Swarm secrets do not. The secrets
cannot be recovered from the machine: one is the database password, the other encrypts sign-in data.

- **The data does not matter:** remove the volume with `sudo docker volume rm dokploy-postgres` and run the role. This
  deletes every project, server and setting in Dokploy. Running apps on other machines keep running.
- **The data matters:** keep the volume and restore by hand. This has not been tested.
