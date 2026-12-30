# Fleet: For the owner

| | |
|---|---|
| Version | 0.13.0 |
| Created | 2026-12-29 12:58 CST |
| Last modified | 2026-12-30 02:09 CST |

Two lists that only the owner can clear. Whoever works on Fleet adds to them and removes an entry once the owner
has dealt with it. Decisions already made are in `DECISIONS.md`.

## Things to do

| # | Added | What | Why it needs you |
|---|---|---|---|
| 6 | 2026-12-30 | Wipe and reinstall the sandbox server, then tell the build. Afterwards add the build's public key (`~/fleet-build/keys/build.pub`) to root's `authorized_keys`, or give a new root password | Miners were found running on it as root, so the build does not use it until it is reinstalled |
| 7 | 2026-12-30 | In the Tailscale admin console, make an OAuth client with "Auth Keys: write" for `tag:server`, and give its id and secret to Fleet as `fleet_tailscale_client_id` and `fleet_tailscale_client_secret` (in the installer's settings) | Fleet joins new machines to the tailnet with it. Without it the Tailscale step of a setup is skipped |
| 8 | 2026-12-30 | When your real central machine exists: keep a copy of the `FLEET_SECRET_KEY` line of `/opt/fleet/settings.env` and of the folder `/var/lib/fleet/app/data/keys/` somewhere else | Without them a restored Fleet cannot log in to any machine or read its saved keys |

## Decisions needed

Work continues with the stated choice until the owner says otherwise.

| # | Added | Question | Choice in use until answered |
|---|---|---|---|

None open.
