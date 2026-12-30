# Fleet: Ideas

| | |
|---|---|
| Version | 0.2.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-30 02:23 CST |

Ideas that are outside the spec. Nothing here is planned.

| # | Added | Idea | Why |
|---|---|---|---|
| 1 | 2026-12-30 | Bind the key that opens Fleet's secrets (`FLEET_SECRET_KEY`) to the central machine, with its TPM or with systemd credentials, instead of keeping it as a line in a settings file | A stolen disk image or a full backup of the machine would then be useless elsewhere. Today whoever has both the data folder and the settings file can open the SSH keys and the keys of the integrations. It does not help against someone who is root on the running machine, and a restore onto a new machine would need a separate copy of the key |

