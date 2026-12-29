# Fleet: guide for agents

| | |
|---|---|
| Version | 0.2.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 12:58 CST |

## What Fleet is

A private, single-operator web app that is the source of truth for the owner's machines. It keeps the
inventory, sets up new machines (bootstrap), and shows health on one screen. `FLEET_SPEC.md` says what
to build. This file and `docs/` describe only what exists now.

## What exists now

- `bootstrap/`: Ansible roles and the installer. Under construction in Phase 0. See `PROGRESS.md`.
- No web app yet.

## Run, test, release

- Bootstrap roles: see `docs/bootstrap.md` and `docs/testing.md`.
- There is no release process yet.

## Rules that must never be broken

1. **This repository is public.** No real names, domains, addresses, machine details or secrets in code,
   tests, docs, commit messages or issues. Use `example.dev`, `atlas`, `app01.nyc`.
2. `bootstrap/` uses nothing from the rest of the repository and works with no Fleet running.
3. Every role runs alone with its tag, and a second run changes nothing.
4. Never weaken a safety rule from the spec to make a test pass. Lockdown and firewall changes always arm
   the automatic undo on the machine first.
5. Pin every version: packages, images, Ansible collections, and Actions by full commit hash.
6. No co-author or attribution lines in commits, pull requests, releases or comments.
7. Update `docs/` in the same change as the code. A change is not finished until they match.
8. Every documentation file starts with a version, a created timestamp and a last modified timestamp.
   Raise the version on each change.
9. Do not add features beyond the spec. Ideas go in `IDEAS.md`.

## Index of docs/

- `docs/architecture.md`: processes, data flow, where things live in the code
- `docs/data-model.md`: tables, relations, rules the schema does not show
- `docs/bootstrap.md`: installer, each Ansible role, order, how lockdown undoes itself
- `docs/integrations.md`: per outside service: endpoints, permissions, version tested, surprises
- `docs/security.md`: who can reach what, sign-in, why each protection exists
- `docs/testing.md`: how to run each kind of test, including on real servers
- `docs/operations.md`: backup, restore, update, go back, common failures

Other files: `PROGRESS.md` (state of the build), `DECISIONS.md` (choices and reasons), `TODO.md` (what only
the owner can do, and decisions waiting for the owner),
`KNOWN_ISSUES.md`, `IDEAS.md`, `SETUP_GUIDES.md` (source text for the guides).
