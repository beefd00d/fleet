# Fleet: For the owner

| | |
|---|---|
| Version | 0.6.0 |
| Created | 2026-12-29 12:58 CST |
| Last modified | 2026-12-29 21:37 CST |

Two lists that only the owner can clear. Whoever works on Fleet adds to them and removes an entry once the owner
has dealt with it. Decisions already made are in `DECISIONS.md`.

## Things to do

| # | Added | What | Why it needs you |
|---|---|---|---|
| 1 | 2026-12-29 | Delete the image tag `setup-check` from the `fleet` package in the repository's package settings | It is left over from the setup check. The build's token cannot delete packages |
| 4 | 2026-12-29 | After the first release: open the `fleet` package on GitHub, check that it is public and linked to the repository | Machines pull the images without a login. The build's token cannot read or change package settings |
| 5 | 2026-12-29 | Protect the branch `master` and the tags `v*` in the repository settings (a ruleset that lets only you push them) | Every central machine installs what `release.yml` signs at a `v*` tag. Whoever can push such a tag can release to all of them. Nothing is protected now |

## Decisions needed

Work continues with the stated choice until the owner says otherwise.

| # | Added | Question | Choice in use until answered |
|---|---|---|---|
| 3 | 2026-12-29 | The spec marks `US FYA` as a common hosting city. In UN/LOCODE that is Fairfax, South Carolina. Fairfax, Virginia is `US FXX`. Which one is meant? | `US FYA`, as the spec says |
