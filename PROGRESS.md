# Fleet: Progress

| | |
|---|---|
| Version | 0.4.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 13:13 CST |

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

- Anything only the owner can do, and any decision waiting for the owner, goes in `TODO.md` with the choice in
  use until it is answered. Remove the entry when the owner has dealt with it.

- Test machines (owner, 2026-12-29): up to 8 at once, and upgraded base snapshots may be used to skip the package
  upgrade. The last proof of a change to `bootstrap/` still runs on the provider's plain image.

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
| `tailscale`, `firewall`, `docker`, undo tool | Merged. Tested by its author on all three systems: join with a key and with a link, second run with no change, ports closed from outside on IPv4 and IPv6 (also Swarm and a second interface), same after reload and restart, undo with and without a restart in the middle, restore with no network. Not yet tested together with the other roles |
| `dokploy_panel`, `dokploy_remote`, `fleet_app` placeholder | Merged. Tested by its author on Ubuntu 24.04 only, with a hand-made firewall. Not yet run with the real `firewall` and `docker` roles |
| `audit` | Merged. Tested by its author on all three systems. 41 unit tests |
| `lockdown`, `install.sh --lockdown` | In progress |
| Second agent breaking the installer and the SSH roles | Done and merged. 12 starting states that locked everyone out now stop with an error and root still working. Fresh install and unchanged second run pass on all three systems. Open items are in `KNOWN_ISSUES.md` |
| Full run of the installer for the central machine by a separate tester, who tries to break the firewall and sign-in | In progress |
| Separate tester tries to break lockdown | Next, after `lockdown` is merged |
| Installer accepts a first login whose sudo asks for a password | Next, after `lockdown` is merged |

Open points:

- After lockdown, a playbook run that leaves `fleet_locked_down` at its default would reopen port 22. The lockdown role must save its state on the machine, and `sshd` and `firewall` must read it.
- `--build` cannot work from a copy of `bootstrap/` alone, because the app's source is elsewhere. To be decided in Phase 1.
- Another SSH port (`-p`) and a first login that is not root each passed alone. Still to run together in the full test.
- Tailnet certificates are now on. The identity header test and the published addresses must be repeated over HTTPS.

## Next

Phase 1 after every "Done when" item of Phase 0 passes.
