# Fleet: Security

| | |
|---|---|
| Version | 0.2.1 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 08:05 CST |

Only `bootstrap/` exists. This file covers the firewall. The roles are described in `docs/bootstrap.md`.

## Who can reach what

| From | Can reach | Why |
|---|---|---|
| Tailnet (`tailscale0`) | Every port, including container ports | The Tailscale policy decides who gets this far |
| Internet, before lockdown | 22 and `fleet_ssh_port` | A mistake during setup must not cut off the first connection |
| Internet, after lockdown | Nothing for SSH | |
| Internet, roles `app` and `prx` | 80/tcp, 443/tcp and 443/udp (HTTP/3) | Only these machines serve public sites |
| Home network, with `fleet_hosting: home` | 22 and `fleet_ssh_port` | A way back in without the tailnet |
| Containers | The internet and each other as Docker allows | |

Rules match the **interface** a packet arrives on, never a private or `100.x` source address. Some providers put a
second, private IPv4 address on the public interface, and other customers may share that network.

## Published container ports

Docker sends traffic for a published port through `FORWARD`, past UFW's `INPUT` rules, so UFW alone leaves it public.
Fleet's rules are in `DOCKER-USER`, which Docker checks first and never empties. They are kept in UFW's `after.rules`
and `after6.rules` ([template](../bootstrap/roles/firewall/templates/docker-rules.j2)).

- **They load before Docker is installed.** An unused chain does no harm, and no panel is public even for a moment.
- **80 and 443 mean the port on the host** (`--ctorigdstport`). `DOCKER-USER` runs after the address was rewritten, so
  `--dport` would see the container's port, and `-p 8080:80` would become public on an `app` machine.
- **There are two paths, and both need rules.** On a network without IPv6, `[::]:8080` is answered by `docker-proxy` on
  the host, so UFW's own rules decide. On a network with IPv6, the packet goes through `DOCKER-USER` in ip6tables.
- **Everything is dropped except from known inside interfaces**: `tailscale0`, `docker0`, `docker_gwbridge` and `br-*`.
  The other way, listing the public interfaces, would miss a second one, such as a provider's private network, and any
  added later. A mistake now closes a port instead of opening it. Only traffic to Docker's networks or to a published
  port is dropped, so other forwarding on the machine is left to UFW.
- **Docker Swarm works with these rules.** Ports published through its ingress network pass `docker_gwbridge` and are
  closed to the internet like any other. Services still reach each other and the internet. 2377, 7946 and 4789 are
  ordinary listeners on the host, so UFW closes them.
- **Interfaces named `br-*` count as Docker's own.** The role stops if the interface to the internet has such a name,
  because every container port would be open.
- **Docker networks with a custom interface name** are still closed to the internet, but their containers cannot use
  another container's published port through the host's address.
- `ufw disable` leaves the Docker rules in place until the next restart. After that restart, published ports are public.
