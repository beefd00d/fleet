# Fleet: For the owner

| | |
|---|---|
| Version | 0.11.0 |
| Created | 2026-12-29 12:58 CST |
| Last modified | 2026-12-30 01:32 CST |

Two lists that only the owner can clear. Whoever works on Fleet adds to them and removes an entry once the owner
has dealt with it. Decisions already made are in `DECISIONS.md`.

## Things to do

| # | Added | What | Why it needs you |
|---|---|---|---|
| 6 | 2026-12-30 | For the Proxmox sandbox server you named: add the build's public key (`~/fleet-build/keys/build.pub`) to root's `authorized_keys` there, and put an API token in `~/fleet-build/secrets.env` as `PROXMOX_API_URL`, `PROXMOX_API_TOKEN_ID` and `PROXMOX_API_TOKEN_SECRET` | The server answers, but the build has no way to sign in. It may not read your own SSH keys |

## Decisions needed

Work continues with the stated choice until the owner says otherwise.

| # | Added | Question | Choice in use until answered |
|---|---|---|---|

None open.
