# Fleet: For the owner

| | |
|---|---|
| Version | 0.3.0 |
| Created | 2026-12-29 12:58 CST |
| Last modified | 2026-12-29 17:31 CST |

Two lists that only the owner can clear. Whoever works on Fleet adds to them and removes an entry once the owner
has dealt with it. Decisions already made are in `DECISIONS.md`.

## Things to do

| # | Added | What | Why it needs you |
|---|---|---|---|
| 1 | 2026-12-29 | Delete the image tag `setup-check` from the `fleet` package in the repository's package settings | It is left over from the setup check. The build's token cannot delete packages |

## Decisions needed

Work continues with the stated choice until the owner says otherwise.

| # | Added | Question | Choice in use until answered |
|---|---|---|---|
| 1 | 2026-12-29 | The Tailscale policy lets `tag:fleet` log in to servers as root with no key. Any local user on the central machine, or a container with `--network host`, gets that too. Keep it, or limit the rule to a user without sudo (Fleet's own jobs would then need another way to become root)? | Kept as it is. Containers on Docker networks are blocked from port 22 on the tailnet. Only the admin user has an account on the central machine |
| 2 | 2026-12-29 | When setup starts as a user that is neither root nor the admin user (such as a provider's `deploy`), that user keeps its SSH key login and its sudo afterwards. Should the installer turn that account's login or sudo off at the end? | Left alone, and listed in `KNOWN_ISSUES.md`. The spec does not ask for it, and removing another account's access could lock the owner out |
