# Fleet: Decisions

| | |
|---|---|
| Version | 0.2.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 06:55 CST |

Choices made where the spec left room, with the reason. Newest last.

| # | Decision | Reason |
|---|---|---|
| 1 | All of Fleet's images are published as one package, `ghcr.io/<owner>/fleet`, told apart by tag (`web-X.Y.Z`, `worker-X.Y.Z`) and always installed by digest | One package has one visibility setting and one signature identity to check. Tags are labels only, because the updater uses digests from the signed release |
| 2 | The `lockdown` role has the `never` tag in both playbooks | Lockdown needs an outside party to confirm a new tailnet login. `install.sh --lockdown` and Fleet do that. A bare playbook run cannot |
| 3 | Shared Ansible variables live in `bootstrap/group_vars/all.yml` with the prefix `fleet_` | One place to read the contract between Fleet, the installer and the roles |
| 4 | Fleet's main address is the Tailscale Service, `https://fleet.<tailnet>.ts.net` | Tested with Tailscale 1.106.6: through a Service the owner's identity headers arrive, forged ones are removed and a tagged machine gets none, the same as plain Serve. A Service also opens no listener, so it does not take port 443 from Traefik. Tested over HTTP only, because certificates were off on the test tailnet. Repeat over HTTPS. See `docs/security.md` |
| 5 | The machine's own address stays as the way back in, on port 8443, and the installer's first Serve uses that port | Serve on the machine's own name opens a real listener. On 443 it stops Traefik from starting, and then Dokploy's installer refuses to run |
| 6 | The Dokploy panel is installed at a pinned version with a checksum of its install script, with the Swarm advertise address `127.0.0.1`, and the role never runs the installer when the `dokploy` service already exists | A second run of the installer while Dokploy is stopped destroys the Swarm. See `docs/integrations.md` |
| 7 | Remote servers are registered in Dokploy by tailnet IP, and the result is read with `server.validate` | Tailnet names do not resolve inside the Dokploy container. `server.setup` answers `true` even when setup failed |
| 8 | The `sshd` role leaves stream-local forwarding on | Dokploy's monitoring of remote servers needs it |
