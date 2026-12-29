# Fleet: Decisions

| | |
|---|---|
| Version | 0.8.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 12:46 CST |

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
| 9 | Ansible collections are installed from GitHub at fixed commit hashes, with `--no-deps` | Ansible Galaxy answered 503 for the whole of one working session, which would have blocked every install. A commit hash also proves the content |
| 10 | `ansible-core` is pinned to the 2.21 series on machines | 2.22 needs Python 3.13, and Ubuntu 24.04 has 3.12 |
| 11 | `--tailscale-auth-key` takes a file that holds the key, never the key itself | A key on the command line shows in the process list |
| 12 | The installer runs the roles from an installed systemd unit that only acts while a `pending` file exists | A transient unit is lost at the restart the `base` role often needs. This one continues by itself after it |
| 13 | The installer supports Debian 13, Ubuntu 24.04 and Ubuntu 26.04, and refuses a machine that already runs something, with no override | Spec default. Machines in use are added through Fleet in Phase 6, not through the installer |
| 14 | The installer's location suggestion asks DB-IP's free web service from the new machine, and suggests a code only for the 100 common cities | The machine has no local database yet. Fleet itself uses the local DB-IP file, as the spec says. Only the machine's own address is sent |
| 15 | Replaces the install-script part of 6: Dokploy is installed by Fleet's own Ansible tasks, with every image pinned by digest, not by Dokploy's script | The script starts with `docker swarm leave --force`, its address always serves the newest version so a checksum breaks whenever it is edited, and it exits 0 when a service could not be created. The cost: compare the script by hand at each Dokploy version change. Steps are in `docs/bootstrap.md` |
| 16 | On the machine's own tailnet name, Fleet is served on 8443 and the Dokploy panel on 8444 | 443 belongs to Traefik |
| 17 | When tailnet certificates are off, the roles publish over HTTP on the tailnet and print a warning. Running them again after HTTPS is turned on switches the same port to HTTPS | `tailscale serve --https` hangs forever without certificates, and the installer must never hang. Traffic inside the tailnet is still encrypted by Tailscale |
| 18 | `dokploy_remote` installs the build tools Dokploy expects itself, at pinned versions with checksums | Dokploy's server setup otherwise runs scripts from the web as root. With the tools present it skips them |
| 19 | The `dokploy_panel` role does not update an installed Dokploy yet. It only notes a different version | An update changes Dokploy's database, and nothing backs that up until Phase 1 adds backups. This differs from spec section 2, which says the installer updates Dokploy |
| 20 | `fleet-audit` reports facts only, each as `known`, `partial` or `unknown`. It never says `ok`. Fleet does all judging | Expected state and severity live in Fleet, so the script never needs to change when the owner accepts a difference |
| 21 | `fleet-audit` never runs `ufw`, and does not ask Docker while Docker is stopped | `ufw status` opens a lock file for writing, and connecting to Docker's socket can start it. Both break "changes nothing". Rules are read from UFW's own files and `iptables-save` |
| 22 | `fleet-audit` does not report the command lines of listening programs, and refuses to run without root | A secret in the middle of a command line cannot be recognized reliably. A run without root would give a half-empty result that looks complete |
| 23 | `/var/lib/fleet` is mode 0711 on the central machine | The group that reads the audit result must reach its folder. Everything else under it keeps its own 0700 |
| 24 | The Docker rules drop everything bound for a container unless it arrives on `tailscale0` or a Docker network. No public interface is named | A second or later interface, such as a provider's private network, is covered without being listed, and a mistake closes a port instead of opening one. The role stops if the interface to the internet is named `br-*` or `docker*` |
| 25 | `app` and `prx` machines open 443/udp along with 80 and 443 | HTTP/3 |
| 26 | The undo timer counts from when it starts, so after a restart the wait begins again from zero | A calendar time depends on the clock being right after the restart, and time sync may need the network that is broken |
| 27 | Arming the undo again keeps the first saved state and restarts the wait. One `confirm` cancels it for every caller. Run only one job per machine | The first saved state is the last one known to work |
| 28 | When the roles run on the machine itself, the firewall role proves a new connection from a network namespace through the real rules and confirms by itself | Nothing outside can reconnect in a detached run. Leaving the timer armed would switch UFW off while Docker and the Dokploy panel start, if the workstation dropped off |
| 29 | Docker is set to the iptables firewall backend explicitly, and versions are pinned through apt preferences | Docker's nftables backend has no `DOCKER-USER` chain. Preferences keep `apt upgrade` on the tested versions too |
| 30 | Tailscale may update itself past the pinned version when the tailnet has automatic updates on. Fleet leaves that alone | It is the owner's tailnet setting |
| 31 | Lockdown state is kept on the machine as a local Ansible fact, and the shared default reads it | An ordinary playbook run after lockdown must not reopen port 22 |
| 32 | Before root login is turned off, the `sshd` role logs in as the admin user for real, with a temporary key through `sshd -i`, and runs sudo. If that fails, Fleet's SSH settings are taken back | `sshd -T` cannot see AllowUsers, PAM, an expired account, folder owners or other sudo rules. Break-testing found 12 starting states that ended with nobody able to log in. The temporary key lives in `/run`, readable by root only, and its line is removed again |
| 33 | `install.sh` never tries root after port 5822 refused the admin user | fail2ban counts one refused root login as 3, so the installer could get its own workstation banned for 30 minutes |
| 34 | The installer calls `sync` before a run starts, after Ansible is installed and before root is closed | A power cut left just-written files empty: an empty script counted as success, and an empty sudoers file locked the admin user out |
| 35 | ARM machines and macOS are not supported and not tested | Owner's decision. The installer refuses other architectures than x86-64. It still avoids bash features newer than 3.2, but nothing checks that on a Mac |
| 36 | Owner confirmed: Dokploy is not updated by the role until backups exist (19), `master` and tag protection wait for Phase 1, Tailscale's own automatic updates are left alone (30) | Owner's answers on 2026-12-29 |
| 37 | Tailscale policy: servers reach each other and Pulse, the central machine reaches servers, and servers reach nothing else on the central machine. The central machine carries `tag:fleet` only, never `tag:server` | Owner's choice. With both tags the server-to-server rule would open the central machine to every server. Log servers are ordinary servers, so log delivery needs no extra rule |
