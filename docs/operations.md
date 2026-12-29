# Fleet: Operations

| | |
|---|---|
| Version | 0.2.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 07:43 CST |

Only `bootstrap/` exists. How it works is in `docs/bootstrap.md`.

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
