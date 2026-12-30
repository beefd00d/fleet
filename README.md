# Fleet

| | |
|---|---|
| Version | 0.1.0 |
| Created | 2026-12-29 19:21 CST |
| Last modified | 2026-12-29 19:21 CST |

A private web app for one person that keeps track of their machines, sets up new ones and shows their health on one
screen. It runs on one of those machines and can only be opened over Tailscale. It is being built: `PROGRESS.md` says how
far it is.

## Install

You need a new VPS with Debian 13, Ubuntu 24.04 or 26.04 and 4 GB of memory, a Tailscale account, and `git` and `ssh` on
your computer.

```
git clone https://github.com/<owner>/fleet && cd fleet
./bootstrap/install.sh root@<ip>
```

It asks what it needs to know and prints the address of Fleet at the end. Later versions are installed with a button in
Fleet.

## Read more

- `docs/operations.md`: updates, backups, and what to do when something is wrong
- `docs/bootstrap.md`: what the installer does
- `docs/security.md`: who can reach what, and why
- `AGENTS.md`: for whoever changes the code
