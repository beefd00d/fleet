# Fleet: For the owner

| | |
|---|---|
| Version | 0.26.0 |
| Created | 2026-12-29 12:58 CST |
| Last modified | 2027-01-01 22:28 CST |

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
| 14 | 2027-01-01 | If your Tailscale policy does not let machines reach each other, add the rules for logs to `grants` before you set up log servers. The text is under "The log servers" in `docs/security.md`. Nobody has tried it: the policy of the test machines already allows it | Without them no machine can send its logs, and Fleet cannot read them |
| 24 | 2027-01-01 | If you want the network and the hosting provider of each machine: make a free API key at [iplocate.io](https://iplocate.io/signup), without a limit to a website, and enter it in Settings > Integrations under **Location lookup** | The build had no account, so it was never tested with a real key. Fleet then sends the public addresses of your rented machines there |
| 25 | 2027-01-01 | If you want GeoLite2 as the fallback database: make a free account and a license key at [MaxMind](https://www.maxmind.com/en/create-account), enter both in Settings > Integrations, and choose **MaxMind GeoLite2** | Only you can accept its license. The build had no account, so the real download was never tested |

## Decisions needed

Work continues with the stated choice until the owner says otherwise.

| # | Added | Question | Choice in use until answered |
|---|---|---|---|
| 11 | 2026-12-31 | May Fleet keep a read-only key of a TrueNAS system? The spec has only Pulse for this. With a key Fleet also shows a waiting update of TrueNAS, the model of the processor, replications that are off or never ran and what the key may do, and it has an answer while Pulse is off | It is built and used only when you enter a key on the tab TrueNAS (`DECISIONS.md` 380). It is apart, so that it can be deleted |
| 13 | 2026-12-31 | Shall Fleet check once a month that your restic backups can be read (`restic check --read-data-subset`)? It needs the path and the password of each repository, and you would have to say which machines hold backups | It is not built (`DECISIONS.md` 527) |
| 15 | 2027-01-01 | May Fleet ask Dokploy with its read-only key where each service runs? The answer also has the environment variables, which Dokploy 0.32.1 replaces by `[redacted]` and Fleet throws away | Yes, with the read-only key only (`DECISIONS.md` 705) |
| 16 | 2027-01-01 | Where should Fleet see whether a service runs on a machine without data in Pulse? | From its own look at the containers every 6 hours, with the age beside it (706) |
| 17 | 2027-01-01 | May one more program, `vmauth`, run on the log machines, so that a machine that sends logs cannot read those of the others? | Yes (707) |
| 18 | 2027-01-01 | Shall log machines get a tag of their own in Tailscale (`tag:log`)? | No, `tag:server` as all others (712) |
| 19 | 2027-01-01 | May Fleet put certificates into the Dokploy of the central machine? It is a change inside Dokploy, not on the machine itself | Yes, in Phase 4b (714) |
| 20 | 2027-01-01 | Do you want one wildcard certificate for the names that only the tailnet can open? | No. Fleet suggests it and you choose (715) |
| 21 | 2027-01-01 | Shall Fleet back up the database of Dokploy? | Not in Phase 4 (717). Turn on the backup in Dokploy until then |
| 22 | 2027-01-01 | May a setup prepare the machine for Dokploy after it has closed public SSH, and go on when that fails? The spec has it before, where a Dokploy that is down leaves public SSH open | Yes, as with Pulse (637) |
| 23 | 2027-01-01 | Shall the log servers keep what comes over syslog (port 5514, used by TrueNAS) in a second, small store of its own, and shall Fleet warn when one sender suddenly sends far more? Today one machine that floods that port pushes the old days of all machines out of a log server, and nothing warns (known issue 542). In a test, 7 GB in 7 minutes deleted four of five old days. Until you answer, it stays as it is. Lines dated in the future are a separate fault and fixed: such a sender can no longer make a log server refuse today's lines |

- To know, nothing to do: Fleet now logs in to every managed machine every 6 hours and runs a check there with sudo that only reads. The lead decided it because the spec requires it (`DECISIONS.md` 262). It finds a rule that only a restart loads, and IPv6 openings. To stop it, tell the lead.
