# Fleet: Progress

| | |
|---|---|
| Version | 0.1.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 05:55 CST |

## Standing rules for everyone working on this

- Keep `AGENTS.md` and `docs/` current **in the same change as the code**. A change is not finished
  until they match, and review checks this.
- Docs say what the code cannot: why it is this way, what was tried and failed, what breaks if it changes.
  Link to files instead of repeating code. Describe only what exists now. Plans stay in `FLEET_SPEC.md`,
  decisions in `DECISIONS.md`. Where the build differs from the spec, say so in the docs.
- Every doc starts with a version, created and last modified timestamps. Raise the version on each change.
- Public repository: example names only, no secrets, real domains or addresses.
- `AGENTS.md` stays under 150 lines. `CLAUDE.md` contains only `@AGENTS.md`.
- At the end of each phase, a fresh agent that reads only `AGENTS.md` and `docs/` is asked to explain one
  realistic change. Whatever it cannot find or gets wrong is fixed.

## Setup check (done)

| Check | Result |
|---|---|
| Credentials for the VM provider, DNS, Tailscale, heartbeat service and GitHub | All answer. Create and delete tested on each |
| Create and delete one VM | Works. No provider firewall attached: a listener on a random high port answered from outside over IPv4 |
| Actions can publish a package | Works. An image was pushed, signed without a key and verified in the workflow. It can be pulled without a login |
| IPv6 from the build workstation | **Not available.** IPv6 tests from outside run from a second VM |

## Phase 0: Central machine and compatibility test (in progress)

| Part | State |
|---|---|
| Role layout and shared variables | Done |
| Installer, `base`, `user`, `sshd` | In progress |
| `tailscale`, `firewall`, `docker` | In progress |
| Dokploy over port 5822, Tailscale Service identity headers | Being researched on test machines |
| `dokploy_panel`, `fleet_app` placeholder, `lockdown`, `audit` | Next |

## Next

Phase 1 after every "Done when" item of Phase 0 passes.
