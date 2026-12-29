# Fleet: Security

| | |
|---|---|
| Version | 0.4.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 10:45 CST |

There is no app yet. This file records what was proven on real machines, and what the design must do because of it.

## Sign-in through Tailscale identity headers

Fleet will trust `Tailscale-User-Login`, which Tailscale Serve adds to each request. Tested with Tailscale 1.106.6,
using a server on `127.0.0.1` that repeats the headers it receives.

| Request | Machine's own name | Service (`svc:fleet`) |
|---|---|---|
| From the owner's computer | Owner's login, name and picture | Same |
| Same, with forged `Tailscale-User-*` headers | Forged values gone, owner's real login | Same |
| From a machine with a tag | No identity headers | Same |
| From a tagged machine, with forged headers | No identity headers | Same |

Forged copies were sent twice, in lower case, and with underscores (`Tailscale_User_Login`). All were removed.
`X-Forwarded-For` is overwritten too.

**Not tested: HTTPS.** Certificates were off for the test tailnet, so this ran over HTTP inside the tailnet. In
Tailscale's source, HTTP and HTTPS use the same code to add these headers. Repeat the test once HTTPS is on.

### What can still forge the headers

Serve protects only requests that go through it. Sent straight to the app:

| From, on the same machine | Result |
|---|---|
| Any local process to `127.0.0.1:PORT` | **Forged login accepted** |
| A container with `--network host` | **Forged login accepted** |
| A container on the app's own Docker network | **Forged login accepted** |
| A container on another Docker network, to the app's address or the host's | Blocked |

### What the design must do

- Bind to `127.0.0.1`, and give Fleet's containers a Docker network that nothing else joins. Never attach them to
  `dokploy-network`, which every Dokploy app can join.
- Treat host networking and access to the Docker socket on the central machine as full access to Fleet. An app
  deployed there through Dokploy must have neither.
- Refuse a request with no `Tailscale-User-Login`. That is what a tagged machine looks like.
- Check the login against the list of allowed logins. Being on the tailnet is not enough.
- **Tag the central machine early.** A request from the machine to its own address carries that machine's identity.
  With a tag that is nobody. Without one, it should be the owner, so any process there could sign in as the owner.
  The tagged case was tested. The untagged case follows from how Tailscale assigns identity, but was not tested.

## Docker goes around UFW

With UFW denying all incoming traffic, a container published with `-p 8088:80` **answered from the internet over
IPv4**. Over IPv6 it did not. A drop rule in `DOCKER-USER` for traffic arriving on the public interfaces closed it.

- Add the rule before Docker is installed. During the whole Dokploy installation, 3000, 80 and 443 were polled
  from outside over IPv4 and IPv6 and never answered.
- Cover every physical interface. A provider's private network is a second one.
- Keep the rule in UFW's `after.rules` and `after6.rules`. It came back after a reload and a restart.
- This matters most for Dokploy: until someone creates the admin account, anyone who reaches port 3000 can.
- The rule does not cover the tailnet. Port 3000 answers any tailnet device that the Tailscale policy lets through,
  over plain HTTP.

## Who can reach what

| From | Can reach | Why |
|---|---|---|
| Tailnet (`tailscale0`) | Every port, including container ports | The Tailscale policy decides who gets this far |
| Internet, before lockdown | 22 and `fleet_ssh_port` | A mistake during setup must not cut off the first connection |
| Internet, after lockdown | Nothing for SSH | Two ways in are left, both only on the tailnet: Tailscale SSH on 22, and the normal server on `fleet_ssh_port` |
| Internet, roles `app` and `prx` | 80/tcp, 443/tcp and 443/udp (HTTP/3) | Only these machines serve public sites |
| Home network, with `fleet_hosting: home` | 22 and `fleet_ssh_port` | A way back in without the tailnet |
| Containers | The internet and each other as Docker allows | |

Rules match the **interface** a packet arrives on, never a private or `100.x` source address. Some providers put a
second, private IPv4 address on the public interface, and other customers may share that network.

## Lockdown

- **Only a login from outside can confirm it.** The machine cannot tell whether someone can reach it. A local check that
  Tailscale is connected does not cover a wrong Tailscale policy, a missing key or a workstation that left the tailnet.
- **The undo is armed before the first change** and survives a restart. It needs no network.
- **It stops for rules that are not Fleet's.** Fleet never removes them, so SSH would stay public after a lockdown that
  says it worked. This includes a rule for a single source address.
- **It stops when the Tailscale key expires within 90 days.** After lockdown an expired key cuts off both ways in. A
  machine with a tag has no expiry. For others, turn it off in the Tailscale admin console.
- Anyone with root can remove the mark that keeps it closed. That is not a new risk, because root can also change UFW.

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
