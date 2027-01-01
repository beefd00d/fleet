# Fleet: For the owner

| | |
|---|---|
| Version | 0.20.0 |
| Created | 2026-12-29 12:58 CST |
| Last modified | 2026-12-31 21:03 CST |

Two lists that only the owner can clear. Whoever works on Fleet adds to them and removes an entry once the owner
has dealt with it. Decisions already made are in `DECISIONS.md`.

## Things to do

| # | Added | What | Why it needs you |
|---|---|---|---|
| 6 | 2026-12-30 | The server is reinstalled (owner, 2026-12-30). Before it goes into Fleet: give root a new password that was never used on the old install, and keep the Proxmox panel and SSH away from the internet as far as the provider allows until Fleet has closed them. Then add it in Fleet when the Proxmox setup is on the live machine | The old install had miners running as root. How they got in is not known; the panel and SSH were open to the internet with a password |
| 7 | 2026-12-30 | In the Tailscale admin console, make an OAuth client with "Auth Keys: write" for `tag:server`, and give its id and secret to Fleet as `fleet_tailscale_client_id` and `fleet_tailscale_client_secret` (in the installer's settings) | Fleet joins new machines to the tailnet with it. Without it the Tailscale step of a setup is skipped |
| 8 | 2026-12-30 | When your real central machine exists: keep a copy of the file `/etc/fleet/private/secret-key.env` and of the folder `/var/lib/fleet/app/data/keys/` somewhere else | Without them a restored Fleet cannot log in to any machine or read its saved keys |
| 9 | 2026-12-30 | When the build is done: limit the Porkbun API key to the address of the central machine again (Settings > Integrations shows the address), and reinstall the Proxmox server | The limit was removed so that test machines can create DNS records. Without it, the key works from anywhere |
| 10 | 2026-12-30 | When the build is done: replace every secret the build used. That is each key in the build's secrets file (DigitalOcean, Tailscale, Porkbun, GitHub, healthchecks.io), the build's SSH key wherever it was added, and every login of the test machines | A test agent printed the file of test logins into its output on 2026-12-30, and the owner chose to go on and wipe afterwards. The records of the build sessions on the workstation hold those values, so delete or lock away those records too |
| 12 | 2026-12-31 | In Tailscale under Access controls, add this to `grants`: `{"src": ["tag:server"], "dst": ["tag:fleet"], "ip": ["tcp:8445"]}`, and give the central machine `tag:fleet`. Nobody has tried it yet. The way with a Service, which survives a move of Pulse, is under "What the Tailscale policy needs" in `docs/security.md` | Fleet never changes the policy. Until then the agents on other machines cannot report to Pulse, and the first "Done when" item of Phase 3 holds only for the central machine |

## Decisions needed

Work continues with the stated choice until the owner says otherwise.

| # | Added | Question | Choice in use until answered |
|---|---|---|---|
| 11 | 2026-12-31 | May Fleet keep a read-only key of a TrueNAS system? The spec has only Pulse for this. With a key Fleet also shows a waiting update of TrueNAS, the model of the processor, replications that are off or never ran and what the key may do, and it has an answer while Pulse is off | It is built and used only when you enter a key on the tab TrueNAS (`DECISIONS.md` 380). It is apart, so that it can be deleted |
| 13 | 2026-12-31 | Shall Fleet check once a month that your restic backups can be read (`restic check --read-data-subset`)? It needs the path and the password of each repository, and you would have to say which machines hold backups | It is not built (`DECISIONS.md` 527) |

- To know, nothing to do: Fleet now logs in to every managed machine every 6 hours and runs a check there with sudo that only reads. The lead decided it because the spec requires it (`DECISIONS.md` 262). It finds a rule that only a restart loads, and IPv6 openings. To stop it, tell the lead.
