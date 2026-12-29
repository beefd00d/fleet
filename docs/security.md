# Fleet: Security

| | |
|---|---|
| Version | 0.2.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 06:43 CST |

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
