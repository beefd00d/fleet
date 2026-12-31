# Fleet

| | |
|---|---|
| Version | 0.2.0 |
| Created | 2026-12-29 19:21 CST |
| Last modified | 2026-12-31 06:33 CST |

The version above is of this page. Fleet's own versions, with what changed in each, are in `releases/`.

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
Fleet. When the notes of a version say so, also run `git pull` and the same command again.

Two more ways to run it:

- `./bootstrap/install.sh --machine-only root@<ip>` sets up a machine without Fleet on it. Fleet itself can do that too, with **Set
  up** on the page of the machine.
- `./bootstrap/install.sh --lockdown <name>` closes SSH to the internet on a machine that you set up with this command. Afterwards you
  log in over Tailscale. The machine opens SSH again by itself when that does not work.

## Read more

- `docs/operations.md`: updates, backups, and what to do when something is wrong
- `docs/bootstrap.md`: what the installer does
- `docs/security.md`: who can reach what, and why
- `AGENTS.md`: for whoever changes the code
