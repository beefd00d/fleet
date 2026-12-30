# Fleet: Operations

| | |
|---|---|
| Version | 0.5.1 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 20:02 CST |

How `bootstrap/` works is in `docs/bootstrap.md`. The web app can be built and started, but nothing installs it on a
machine yet: `fleet_app` still runs a placeholder.

## The web app's database

Everything is in `FLEET_DATA_DIRECTORY` (`/data` in the images): `fleet.sqlite`, `backups/`, and
`dbip-city-lite.mmdb`, which the worker downloads again when it is deleted.

- **Before it changes the tables, `web` copies the database** to `backups/before-migration-<time>.sqlite` and checks the
  copy. If that fails, nothing is migrated and Fleet does not start. A new database is not copied. When the migration
  fails and nothing was changed, the copy is removed again.
- These copies are never removed, and they are on the same disk. They help after a bad update, not after a lost disk.
- **To go back:** stop `web` and `worker`, delete `fleet.sqlite-wal` and `fleet.sqlite-shm`, put the copy in the place of
  `fleet.sqlite`, and start the version from before. With the two files left there, SQLite would mix them into the copy.
- Never copy `fleet.sqlite` alone while Fleet runs. The newest changes are in `fleet.sqlite-wal`.

| In the log | Meaning |
|---|---|
| `Settings are missing or wrong` | Names the setting, never its value. See `.env.example` |
| `migrations were skipped` | The new version has a migration dated before one that is applied. A mistake in the release |
| `rows that refer to missing rows` | The database is damaged. Go back to a copy |
| `A server function failed` | Has the reason that the browser does not show |
| `Refused a request`, `untrusted_proxy` | The request did not come through Tailscale Serve, or `FLEET_TRUSTED_PROXIES` is wrong |
| `The location database cannot be used` | "Detected from IP" does not work, and locations are chosen by hand. Look for `could not be downloaded` in the log of `worker` |
| Nothing after the start of `worker` | It waits for `web` to create or migrate the database |

## Opening Fleet and the Dokploy panel

From a device on the tailnet, with the central machine's own name:

| What | Address |
|---|---|
| Fleet (a placeholder for now) | `https://atlas.<tailnet>.ts.net:8443` |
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
