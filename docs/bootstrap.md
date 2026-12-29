# Fleet: Bootstrap

| | |
|---|---|
| Version | 0.1.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 05:55 CST |

Everything that changes how a machine is set up lives in `bootstrap/`. It uses nothing from the rest of
the repository.

## Layout

| Path | What it is |
|---|---|
| `bootstrap/machine.yml` | Playbook for any machine. Roles in order, one tag per role |
| `bootstrap/central.yml` | Playbook for the central machine. Same roles, plus `dokploy_panel` and `fleet_app` |
| `bootstrap/group_vars/all.yml` | Every shared variable with its default. Roles read these names and no others |
| `bootstrap/roles/<role>/` | One role per setup step |

## Variables

All shared variables start with `fleet_` and are defined once, in
[`bootstrap/group_vars/all.yml`](../bootstrap/group_vars/all.yml). Settings for one machine come from
`/etc/fleet/bootstrap.yml` on the machine, or from inventory variables.

## Lockdown is never part of a normal run

The `lockdown` role carries the `never` tag, so it runs only when asked for by name. Closing public SSH is
safe only when something outside the machine then proves it can still log in over the tailnet, and a plain
playbook run has nobody to do that.

The roles themselves are being written. This file is filled in as each one lands.
