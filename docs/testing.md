# Fleet: Testing

| | |
|---|---|
| Version | 0.1.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 05:55 CST |

Nothing to run yet. This file is filled in as tests land.

## Real servers

Tailscale, the firewall and lockdown are tested on disposable virtual machines, never with mocks alone.
A test must only ever connect to machines it created itself, and must check that before every connection.
