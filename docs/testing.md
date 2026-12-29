# Fleet: Testing

| | |
|---|---|
| Version | 0.3.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 07:43 CST |

## Checking bootstrap/ without a server

In `bootstrap/`, with a virtual environment in `.venv` (ignored by Git) that has `requirements.txt` and
`ansible-lint`, and the collections from `requirements.yml` installed with `--no-deps`:

```
ansible-lint --offline --profile production central.yml machine.yml roles/<role>
shellcheck -x -P .. install.sh remote/*.sh
```

## Real servers

Tailscale, the firewall and lockdown are tested on disposable virtual machines, never with mocks alone.
A test must only ever connect to machines it created itself, and must check that before every connection.

### The installer on a new VM, with nobody present

```
./bootstrap/install.sh --machine-only --yes --name atlas --location nyc --admin-user alex --domain example.dev \
  --admin-key-file test.pub --ssh-identity test --ssh-option StrictHostKeyChecking=accept-new root@192.0.2.10
```

Set `XDG_STATE_HOME` to a temporary folder, so tests do not leave entries in `~/.local/state/fleet`. After a
rebuild, delete that folder, because the VM has a new host key.

Test on Debian 13, Ubuntu 24.04 and Ubuntu 26.04. They differ in how SSH starts, in time sync and in sudo.

- **Second run:** the same command must ask nothing and report `changed=0`.
- **Dropped connection:** kill the local `ssh` processes during "Upgrade all packages", and separately
  `install.sh` itself. The same command attaches again.
- **Failure:** put a wrong `fleet_timezone` in `/etc/fleet/bootstrap.yml`, run, correct it, run again.
- **Preview:** `ansible-playbook -i hosts.yml machine.yml --check --diff` must reach the end, both on a new machine
  and on a finished one.
- **bash 3.2:** run `install.sh` with the bash from the `bash:3.2` image, which is what macOS has.
- **Questions:** wrap the command in `script -qec "..." transcript` and pipe the answers in, because the console
  password is only shown on a terminal.

Do refused-login checks last. `fail2ban` bans the tester for 30 minutes on both ports. A rebuild also ends that.

### dokploy_panel, dokploy_remote and fleet_app

Needs a central machine with 4 GB and a second machine with 2 GB, both on the tailnet, with UFW, the `DOCKER-USER`
rules and Docker in place. IPv6 is polled from the second machine if the workstation has none.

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
| Open `/whoami` on port 8443, with and without a forged `Tailscale-User-Login` | The owner's login both times. Empty from a tagged machine |
| From a container on `dokploy-network`, open the placeholder by container address, name, gateway and host address | Never answers. A container on `fleet-private` does, as proof that the test works |
| Restart both machines | All of the above still holds |
| Register the second machine through the API and read `server.validate` | Docker, Swarm, network, Traefik and tools present, with the versions of the role |
