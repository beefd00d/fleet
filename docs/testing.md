# Fleet: Testing

| | |
|---|---|
| Version | 0.2.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 08:05 CST |

## Static checks

```
ansible-lint bootstrap/roles/tailscale bootstrap/roles/firewall bootstrap/roles/docker
shellcheck bootstrap/roles/firewall/files/*
```

## Real servers

Tailscale, the firewall and lockdown are tested on disposable virtual machines, never with mocks alone.
A test must only ever connect to machines it created itself, and must check that before every connection.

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
- Without a second machine that has IPv6, a network namespace joined to the machine by a `veth` pair can stand in for
  an outside IPv6 client. It passes the same rules, but does not test the provider's network.
- Run the role in both ways: from another machine, and on the machine itself with `-c local`. They confirm differently.
