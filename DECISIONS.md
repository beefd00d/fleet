# Fleet: Decisions

| | |
|---|---|
| Version | 0.1.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 05:55 CST |

Choices made where the spec left room, with the reason. Newest last.

| # | Decision | Reason |
|---|---|---|
| 1 | All of Fleet's images are published as one package, `ghcr.io/<owner>/fleet`, told apart by tag (`web-X.Y.Z`, `worker-X.Y.Z`) and always installed by digest | One package has one visibility setting and one signature identity to check. Tags are labels only, because the updater uses digests from the signed release |
| 2 | The `lockdown` role has the `never` tag in both playbooks | Lockdown needs an outside party to confirm a new tailnet login. `install.sh --lockdown` and Fleet do that. A bare playbook run cannot |
| 3 | Shared Ansible variables live in `bootstrap/group_vars/all.yml` with the prefix `fleet_` | One place to read the contract between Fleet, the installer and the roles |
