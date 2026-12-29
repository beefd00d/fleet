# Fleet: Progress

| | |
|---|---|
| Version | 0.2.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 07:45 CST |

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
| Compatibility tests by hand | Done. A Tailscale Service passes the owner's identity headers and removes forged ones. Dokploy set up a remote server over the tailnet on port 5822 and deployed an app, with 22 and 5822 closed from outside on IPv4 and IPv6. Tested over HTTP only: certificates were off on the test tailnet. See `docs/integrations.md` and `docs/security.md` |
| Installer, `base`, `user`, `sshd` | Merged. Tested by its author on Debian 13, Ubuntu 24.04 and 26.04: fresh install, second run with no change, dropped connection, failure and resume, password start. Not yet tested by a second agent, or together with the other roles |
| `tailscale`, `firewall`, `docker`, undo tool | In progress |
| `dokploy_panel`, `dokploy_remote`, `fleet_app` placeholder | In progress |
| `audit` | In progress |
| `lockdown`, `install.sh --lockdown` | Next, after the undo tool is merged |
| Full run of the installer on a fresh machine by a separate tester, who also tries to break the firewall and lockdown | Next |

Open points:

- After lockdown, a playbook run that leaves `fleet_locked_down` at its default would reopen port 22. The lockdown role must save its state on the machine, and `sshd` and `firewall` must read it.
- `--build` cannot work from a copy of `bootstrap/` alone, because the app's source is elsewhere. To be decided in Phase 1.
- Not tested: a real macOS workstation, `-p` with another port, a first login that is not root.

## Next

Phase 1 after every "Done when" item of Phase 0 passes.
