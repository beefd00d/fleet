# Fleet: Ideas

| | |
|---|---|
| Version | 0.5.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-31 07:52 CST |

Ideas that are outside the spec. Nothing here is planned.

| # | Added | Idea | Why |
|---|---|---|---|
| 1 | 2026-12-30 | Bind the key that opens Fleet's secrets (`FLEET_SECRET_KEY`) to the central machine, with its TPM or with systemd credentials, instead of keeping it as a line in a settings file | A stolen disk image or a full backup of the machine would then be useless elsewhere. Today whoever has both the data folder and the settings file can open the SSH keys and the keys of the integrations. It does not help against someone who is root on the running machine, and a restore onto a new machine would need a separate copy of the key |
| 2 | 2026-12-30 | Detect a machine's addresses during the login test, so that the preview of names on the review is exact | The setup finds addresses after the review today, so the job can add records the review did not list |
| 3 | 2026-12-30 | Try Porkbun's `dryRun` once on a test domain, then show nameserver warnings on the review | The spec asks for `dryRun` on the review; it is unused because it was never tested |
| 4 | 2026-12-31 | Save the reason of a failed run in `schedule_run` and show it in Settings > Diagnostics | Today it is only in the log of `worker`. The text can come from a machine, so it would have to be cut and escaped |
| 5 | 2026-12-31 | Measure the polls of Pulse and Tailscale, as sums for each hour | They leave no rows, so Diagnostics cannot show that one became slow |
| 6 | 2026-12-31 | A line over time for one task and machine in Diagnostics | Shows when something became slower. Today the periods have to be compared by hand |
| 7 | 2026-12-31 | A token for an ntfy server that wants a login | The spec only names ntfy. Today the topic must be open to whoever knows it |
