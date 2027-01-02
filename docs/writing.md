# Fleet: Writing texts for the screen

| | |
|---|---|
| Version | 1.2.0 |
| Created | 2027-01-01 16:30 CST |
| Last modified | 2027-01-02 04:44 CST |

For every text the owner reads: labels, buttons, messages, findings, output of jobs and the files in `guides/`. The reader is a system administrator and a native speaker. Write
as a good admin tool does. Do not use "simple English" that no one would say.

## Rules

- **Meaning first.** A sentence about SSH, the firewall, an undo, updates or backups says exactly what the code does. Never promise more.
- **Short, direct, active.** "Fleet does not know this address", not "This address is not known". Use specific nouns instead of "it", "one" and "that".
- **The possessive instead of a chain of "of".** "The machine's page", not "the page of the machine".
- **"If" for a condition,** "when" for a time.
- **Sentence case** for titles, labels and buttons. A button is a verb: "Close public SSH".
- **No contractions,** no "please", no exclamation marks, no emojis. American spelling.
- **Name a page as the screen does:** "the Checks tab", "the Domains page", "Settings > Backups". `src/shared/pageReferences.ts` turns these into links. Another order is not a link.
- **An error says what happened, then what to do.** No blame, and no "an error occurred".
- **Some texts are data.** The `value` and `state` of a finding, which for updates come from `updateUrgency.ts`, `interruptedNote` and the texts of triggers are saved and compared. Changing one changes behavior.

## Words

| Use | Not | Why |
|---|---|---|
| the Fleet host | central machine, Fleet's own machine | One name for the machine that Fleet runs on. In code it is `isCentral`, and comments there still say "central machine" |
| machine; node and guest for Proxmox | host, server | "Host" only in Fleet host, hostname and a host address. A guest is not listed as a machine |
| rDNS, DNS names | the name of an address, names in DNS | The usual terms |
| finding, problem | | A finding is something not as expected. A problem is why something failed |
| check, read | look at, ask | Say what is done |
| respond, response | answer | For machines and ports. "Get no response" |
| restart, set up | reboot, bootstrap | One word each |
| API key, token, OAuth client, ping URL, secret key | key, client, access | The name each service uses: Porkbun and TrueNAS, Pulse, Tailscale, the heartbeat, Fleet itself |
| initial user | the first login | The user a setup started with |
| unknown, outdated, no longer | not known, old, not any more | |
| automatically, manually | by itself, by hand | |
| someone, anyone, no one | somebody, whoever, nobody | |
| location (of a monitor), external service | place, outside service | |
| Fill in the defaults | Reset to default | On a form in Settings: it only fills in the fields, and **Save** is still needed |
| Reset to default | Fill in the defaults | On a schedule: it asks, and then applies the default at once |
| UTC, daylight saving time | summer time | Schedules are kept in UTC and shown in the chosen timezone |

These stay as they are: Kind, Role, **Fix it**, **This is expected**, **Close public SSH**, Default for machines, On and Off.

## Examples

| Before | After |
|---|---|
| A guest is no machine in Fleet | Fleet does not list guests as machines |
| There is no such page | Page not found |
| Put the value of Fleet back | Restore Fleet's version |
| Keep what is at Porkbun | Keep Porkbun's version |
| Go on with the rest | Continue with the rest |
| Names in DNS | DNS names |
| Seconds to wait for an answer | Timeout in seconds |
| There is no room for the backup | There is not enough space for the backup |
| Updates of packages cannot open SSH | Package updates cannot open SSH |
| The machine undoes the change by itself when nobody proves that they can still log in | The machine undoes the change automatically unless a login confirms that access still works |
