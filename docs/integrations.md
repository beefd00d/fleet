# Fleet: Integrations

| | |
|---|---|
| Version | 0.52.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2027-01-02 10:06 CST |

| Service | Client |
|---|---|
| iplocate.io | `src/server/integrations/iplocate.ts`. The saved key: `iplocateAccess.ts` |
| DB-IP | `src/server/integrations/dbIpCityLite.ts` |
| MaxMind GeoLite2 | `src/server/integrations/geoLite.ts`. The saved keys and the choice: `maxmindAccess.ts` |
| Reverse DNS | `src/server/integrations/reverseDns.ts` |
| Porkbun | `src/server/integrations/porkbun.ts`, behind the interface in `dnsProvider.ts` |
| GitHub, list of releases | `checkForReleases` in `src/server/updates/releases.ts` |
| GitHub, files of a release, signatures and images | Not in the app. `bootstrap/roles/fleet_app/files/fleet`, on the machine |
| Tailscale, keys for new machines | `src/server/integrations/tailscale.ts`. The saved client and its test: `tailscaleAccess.ts` |
| Tailscale, devices | `src/server/integrations/tailscaleDevices.ts`, the first `Integration` |
| Tailscale, addresses of a name | `src/server/integrations/tailnetNames.ts`, through DNS and not the API |
| Nameservers of a domain, and public DNS servers | `src/worker/domains/askDns.ts` |
| Webhook, ntfy, Discord | `src/server/notifications/sendMessage.ts` |
| Pulse, reading | `src/server/integrations/pulse.ts`. The saved access: `pulseAccess.ts` |
| Pulse, tokens of agents and Proxmox nodes | `src/server/integrations/pulseSetup.ts` |
| Pulse, its first setup | Not in the app. `bootstrap/roles/tailnet_services/files/fleet-pulse`, on the Fleet host |
| TrueNAS | Through Pulse: `src/server/integrations/pulseTrueNas.ts`. Directly, only with a key: `src/worker/trueNas/trueNasClient.ts`, with the access in `src/server/trueNas/trueNasAccess.ts` |
| SFTP storage | `src/worker/sftp/sftpClient.ts`, over `ssh` |
| Dokploy | `src/server/integrations/dokploy.ts`, for the worker only. The two keys: `src/server/dokploy/dokployAccess.ts`. `fleet-pulse` on the Fleet host has a small client of its own |
| Let's Encrypt | No client yet. The addresses: `src/server/certificates/certificateSettings.ts` |
| VictoriaLogs | `src/server/integrations/victoriaLogs.ts`. The servers and tokens: `src/server/logServers/logServers.ts` |
| Tailscale otherwise | None in the app. The roles use the commands on the machine |

A new client goes into `src/server/integrations/`. For the setup of Dokploy, and for the Services of Tailscale, this file records what was
proven on disposable Ubuntu 24.04 machines on 2026-12-29, by hand and then with the roles, for whoever writes a client.

## Let's Encrypt

ACME (RFC 8555). The addresses were read on 2027-01-02. Fleet does not ask it yet.

| Service | Directory |
|---|---|
| Let's Encrypt | `https://acme-v02.api.letsencrypt.org/directory` |
| Staging | `https://acme-staging-v02.api.letsencrypt.org/directory` |

What was learned about the library `acme-client` 5.4.0, which the spec names and only the tests use so far, and from an order at Pebble 2.8.0, the test server of Let's Encrypt:

- **It cannot ask when to renew** (ARI, RFC 9773). Both directories have `renewalInfo`: ask `<that address>/<key ID of the authority>.<serial number>`, both in base64url, without a signature. `renewalIdOf` in `tests/testCertificates.ts` makes that name. The answer has `suggestedWindow` with `start` and `end`, and `retry-after` in seconds.
- **It repeats a request up to 5 times by itself after 429 and after an error of the server,** and waits as long as `retry-after` says, which can be hours. `acme.axios.defaults.acmeSettings.retryMaxAttempts = 0` turns that off, for the whole process.
- A name and its wildcard are two proofs at the same `_acme-challenge` name with two values. The authorization of a wildcard has the name without the star, and `wildcard: true`.
- Let's Encrypt refuses an order with a name and a wildcard that covers it, such as `shop.example.dev` with `*.example.dev`. Known from its forum, not tried. Pebble accepts it.
- After `finalize` an order is `processing` first. The certificate comes with the one of the authority behind it, in PEM.

## Webhook, ntfy and Discord

One POST with JSON for each message, 10 seconds for the answer, no redirect. Any 2xx counts as arrived. Read on 2026-12-31: <https://docs.ntfy.sh/publish/> and
<https://docs.discord.com/developers/resources/webhook>.

| Format | What is sent | Limits |
|---|---|---|
| Webhook | `id`, `kind` (`finding`, `recovery`, `daily_summary`, `test`), `severity` or null, `machine` or null, `title`, `body`, `createdAt`. The `id` stays when a failed message is sent again | Fleet cuts the body at 3,500 bytes, for all |
| ntfy | `topic`, `title`, `message`, `priority` to the address **without** the topic. Priority 5 is critical, 4 a warning, 3 the rest | Above 4,096 bytes ntfy makes a file of the message. A server that wants a login is not supported |
| Discord | An embed and `allowed_mentions` with an empty `parse`, to `?wait=true`, because Discord otherwise answers before it has saved the message | 256 signs for a title and 4,096 for a text, after escaping |

Tried on 2026-12-31: ntfy with ntfy.sh. Discord only with a stand-in, so what its app makes of the escaped text was not seen.

## The heartbeat service

A GET to the address that the owner entered, 10 seconds, no redirect. Tested on 2026-12-31 with healthchecks.io. Another service works when it takes a GET and answers with 2xx.

- healthchecks.io answers with 200 also when it does **not** know the check: the text is then `OK (not found)`, or `OK (rate limited)` when signals come too often. Fleet reads the text and calls both a failure.
- After Fleet was stopped, a check with a period and a grace time of 1 minute each went to `down` within 2 minutes of the last signal.

## Location lookup

Who says where an address is, in this order:

1. **iplocate.io**, when the owner entered its API key.
2. **The fallback database** on Fleet's own machine: DB-IP City Lite, which needs no key and is what a new Fleet uses, or GeoLite2 of MaxMind, which the owner can choose once its keys work.
3. **DB-IP City Lite in place of GeoLite2**, while the owner chose GeoLite2 and Fleet has no file of it that it may use.

The next one is asked when the one before does not work, and after iplocate.io also when that does not know the city. An address that the chosen database does not have has no place. `lookUpLocation` (`src/server/locations/suggestLocation.ts`) and
`findPlaceLocally` (`src/server/locations/fallbackDatabase.ts`) do this. No failure blocks a page or a setup.
Each value is shown with a link to who said it (`LookupSourceLink`), which DB-IP and MaxMind require. iplocate.io requires none for its API.

Every kind of machine but those at home is looked up. The installer does not use any of this: it asks the web service of DB-IP, see `docs/bootstrap.md`.

## iplocate.io

Says where an address is, which network has it and who hosts it. Optional. Read on 2027-01-01: <https://www.iplocate.io/docs>, <https://www.iplocate.io/pricing>, <https://www.iplocate.io/legal> and the official client `iplocate/node-iplocate`.
**Tested on 2027-01-01 without a key**, with three addresses of public DNS servers. Never with a real key: see `KNOWN_ISSUES.md` (571).

| | |
|---|---|
| Request | `GET https://iplocate.io/api/lookup/<address>`, one address each. Asking for several at once needs a paid plan |
| Key | In the header `X-API-Key`. It also works as `?apikey=`, which would end up in logs. It has no permissions to choose. One that is limited to a website does not work for Fleet |
| Limit | 1,000 requests a day with the free key, 50 without one. The answer has `x-ratelimit-limit`, `-remaining` and `-reset` |
| Failures | The daily run goes on after one address that fails, and stops when a whole group of 10 does |
| Time for an answer | 3 seconds. After a failure Fleet waits 10 minutes before it asks again |
| Terms | The data may be received, stored, processed and shown. No public API may be built from it |

An answer, with made-up names and without what Fleet does not read:

```json
{
  "ip": "192.0.2.10",
  "country_code": "US",
  "subdivision": "New York",
  "city": "New York City",
  "asn": { "asn": "AS64500", "name": "Example Network", "route": "192.0.2.0/24" },
  "privacy": { "is_hosting": true },
  "hosting": { "provider": "Example Cloud", "region": "us-east-1", "service": "EC2" }
}
```

- **What is sent** is in `docs/security.md`. An answer is kept in `address_lookup` and used for 12 hours. The task `specs_refresh` asks again once a day for each public address, and the worker within seconds for a new one. Opening a page sends nothing: the tab Storage uses only an answer that is saved already (`savedOnly`). Forms ask for the address that was typed.
- `hosting.region` and `hosting.service` come only for providers that publish which of their networks is what, such as the large clouds. **None of the three answers had them**, and the names here are from the documentation.
- `hosting` is missing when the provider is not known, also when `privacy.is_hosting` is true. Fleet then shows "a datacenter of an unknown provider". There is no name of a datacenter in any field: "Datacenter detection" on its website is this yes or no.
- The city of a hosting provider can be that of its office. Public DNS servers have one place, although they are in many.
- New York is `New York City` here. `placeNames.ts` knows that.
- An IPv6 address comes back in its long form, so Fleet keeps the one that it asked about.
- Errors: 400, 401, 404, 429 and 500 with `{"error": "..."}`. The documentation says 401 for a wrong key and its own clients expect 403, so Fleet takes both. 404 is an answer: nothing is known.
- Most pages of its documentation refuse programs. Read them in a browser.

## DB-IP City Lite

The fallback database that needs no key. Finds the city of an IP address. Client: `src/server/integrations/dbIpCityLite.ts`. Tested with the file of December 2026.

| | |
|---|---|
| Address | `https://download.db-ip.com/free/dbip-city-lite-2026-12.mmdb.gz`, a new one each month. No key |
| Size | 59 MB, 125 MB unpacked, in the MaxMind DB format |
| Kept as | `dbip-city-lite.mmdb` in `FLEET_DATA_DIRECTORY`, not in backups |
| License | CC BY 4.0. Every page that shows a result needs a link to `https://db-ip.com` |

**Lookups stay on the machine.** Only the download goes out, and it contains nothing about the owner. The worker looks at its start and then every hour (`keepLocationDatabases`), and makes it
when the file is missing or damaged. Damaged
means that the file does not open as a DB-IP database of cities. It needs `FLEET_LOCATION_DATABASE_ADDRESS`, which only
the worker image sets, so tests and `pnpm dev` never download. The task `location_database_refresh` replaces it every month. Both do nothing while GeoLite2 is in use, and the old file stays until then. When that fails, the old file stays, and the next try is a month later or **Run now**. Settings > Integrations shows a failure only while there is no file.

- A download has 10 minutes and must be a readable city database before it replaces the old file. The size and format are
  all that can be checked: Fleet knows no checksum for it.
- When the file of the new month answers 404, Fleet takes the month before.
- **Fleet does not record which month is installed.** The date of the file on the machine
  (`sudo ls -l /var/lib/fleet/app/data/dbip-city-lite.mmdb`) is the day of the download, so it holds that month or the one
  before. The file itself has the moment it was made, `buildEpoch` in the `metadata` of `mmdb-lib`, which no code reads.
- `web` and the worker read only the few hundred places of the file that an answer needs, about 1 millisecond for each
  lookup, and keep nothing. `readIpDatabase` in `ipDatabase.ts` opens the file, also those of GeoLite2. `withFileBuffer` in `fileBuffer.ts` shows the file to `mmdb-lib` as a `Buffer`, with only what the
  library calls. Compare that when its version changes. For 20,000 random addresses the answers were those of the whole file in memory.
- A failed lookup is a note for the owner, never an error. The reason is in the log of `web`.

Surprises in the data:

- A district can follow the city: `Toronto (Old Toronto)`. Fleet removes it.
- One place has several spellings: `St Louis` and `St. Louis`, `Baden-Wurttemberg` and `Baden-Württemberg`.
- It uses `Frankfurt am Main`, `Bengaluru` and `Washington D.C.`. Every one of the 100 common cities was found with the
  names in the file.
- Public resolvers show how wrong it can be: the IPv4 address of one is in California and its IPv6 address in Montreal.
- Private and example addresses have no entry. The country `ZZ` means none.

## MaxMind GeoLite2

The other fallback database: GeoLite2 City for the place, and GeoLite2 ASN for the network. Optional, needs a free account. **Never tested with a real account**: see `KNOWN_ISSUES.md` (572). Read on 2027-01-01:
<https://dev.maxmind.com/geoip/updating-databases/>, <https://dev.maxmind.com/geoip/geolite2-free-geolocation-data/>, <https://www.maxmind.com/en/geolite2/eula>, and the source of MaxMind's own updater, `maxmind/geoipupdate` version 8, because the
documentation does not describe the first of the two requests.

| | |
|---|---|
| Which version is the newest | `GET https://updates.maxmind.com/geoip/updates/metadata?edition_id=GeoLite2-City`, with `md5` and `build_epoch` in the answer. Counts as no download, so it is also the test of the keys |
| Download | `GET https://updates.maxmind.com/geoip/databases/GeoLite2-City/download?build_epoch=<number>&suffix=tar.gz` |
| Login | Basic, with the account ID and the license key. |
| Limit | 30 downloads a day. Fleet makes at most two in a run, and only when there is a newer version |
| New versions | City on Tuesdays and Fridays, ASN on working days |
| Size | About 60 MB and 10 MB, as a compressed archive |
| Kept as | `geolite2-city.mmdb` and `geolite2-asn.mmdb` in `FLEET_DATA_DIRECTORY`, not in backups |

- **The download redirects** to a storage at Cloudflare. `fetch` does not send the login there, and a test holds it to that.
- The checksum is the MD5 of the database in the archive, not of the archive. With another one, or a file that does not open, the old file stays.
- The worker does all downloads, in the task `geolite_refresh`: once a day, and at once after GeoLite2 was chosen or its keys were saved or tested. Also at its start when the files are missing, as after a restore.
- 401 is a wrong account ID or license key, 403 an account that may not download it, 429 the limit.
- A database that failed to download is no reason to stop using the old one, as long as the license allows that.

**What its license asks, and how Fleet does it.** [GeoLite End User License Agreement](https://www.maxmind.com/en/geolite2/eula):

| Section | Asks | In Fleet |
|---|---|---|
| 3 | Name MaxMind as the source, for example with "This product includes GeoLite Data created by MaxMind, available from https://www.maxmind.com" | This sentence in Settings > Integrations while GeoLite2 is chosen. "GeoLite Data created by MaxMind", with the link, beside each value |
| 5 | Do not use it to find a household, a person or a street | Fleet looks up servers, never machines at home, and shows no more than a city |
| 6.1, 6.2 | Do not give it to others, and protect it | The files can be read only by Fleet's user. No backup, release or test has a part of them |
| 6.3 | Use a new version promptly, and destroy old ones within 30 days after a new one came out | A daily look. **A file is never used when it was made more than 30 days ago.** The worker deletes it within an hour after that, also while the daily task is turned off. That is earlier than the license asks, because Fleet cannot know of a new version while its downloads fail |
| 6.3 | Destroy everything when the license ends | Going back to DB-IP, and removing the keys, deletes the files at once. **When you end the license at MaxMind, do one of both** |

"Everything" also covers what was read from the files. So each `geolite_refresh` looks up again what Fleet keeps of them (`renewPlaces`, `renewLocalNetworks`), and going back replaces it with what DB-IP says or deletes it. A backup of Fleet's database can have such a place or network for the 14 days that it is kept.

## Reverse DNS

Finds the names of the public addresses of all machines, to show them. Nothing is compared or judged. The worker asks once a day
(`specs_refresh`), and within seconds for an address that was never looked up.

- **What leaves the machine is the address, as a DNS question.** It goes to the resolver of the system, in the container
  Tailscale's `100.100.100.100`, which passes it on to the resolver of the tailnet. Without one, the resolver of the machine gets it. Addresses on the tailnet, private and home
  addresses are never asked for.
- A lookup has 3 seconds and one try. All run at the same moment, so that the worker is held up only once.
- `ENOTFOUND` and `ENODATA` mean that there is no name. Any other failure is unknown and changes nothing. No failure stops the
  refresh.
- Whoever runs the address writes the answer. Fleet keeps at most 5 names and only shows them. Never trust one.
- `NODE_ENV` must be `production`. Tests and `pnpm dev` therefore never ask, and unit tests pass a function of their own.

## Public DNS servers

After a name was pointed at a machine, the worker asks for its A and AAAA records in two stages:

1. **The nameservers of the domain at Porkbun,** from its NS records in the database. Their own addresses come from the DNS server of the Fleet host.
2. **1.1.1.1 (Cloudflare), 8.8.8.8 (Google) and 9.9.9.9 (Quad9),** only when every nameserver that is waited for gives the new addresses. Never about a type that was removed.

**Never ask a public server before that.** Porkbun publishes a change after about 3.5 seconds. A public server that is asked for a new name earlier learns "no such name", keeps that for 30 minutes, and gives
it to everybody who uses it. So the first look is 5 seconds after the change, and nothing else in Fleet looks a name up in public DNS.
**One look with the new value is not enough.** An address of a nameserver of Porkbun has many servers behind it: after its first right answer it gave "no address" again for up to 2.8 seconds (5 of 32 measured pairs, 2026-12-31). So Fleet asks
public servers only after two looks in a row in which the nameservers gave the new value, the second at least 5 seconds after the end of the first. For one that gave an old answer in between, or none, the count starts again. Only one that is given up, because it stays silent, is left out.
The same goes for a removed AAAA record: a public server that is asked keeps "no address", and visitors over IPv6 would get that for up to 30 minutes after the record is back.

| | |
|---|---|
| How | Plain DNS over UDP port 53, with the resolver of Node (`askDns.ts`). No key |
| How often | Every 15 seconds until all agree, until about 20 minutes after the change. When no server answered, the pause doubles up to a minute |
| Time limit | 2 seconds for each stage, all servers at once. With finding the nameservers a look takes at most 6 seconds. Without an answer after 0.7 seconds the question is sent once more, because about 1 % of the packets are lost, and either answer counts |
| Tested | 2026-12-30 with `example.com`: an address, and a name that does not exist |

- Porkbun gives a domain four nameservers, each with one IPv4 address and no IPv6 address. One that did not answer in 3 looks is not waited for any longer when at least two others answer, and the output and the note name it. One that gives an old address is always waited for.
- When the nameservers do not answer, or Fleet has read no NS records, no public server is asked, and the step ends as skipped.
- "No such name" and "no record of this type" are answers. A refusal, a server error and silence are "does not answer", which never counts as agreement.
- Each company has many servers with a memory of their own, so the same address can give the old answer again after a new one. Fleet asks once more only while they disagree.
- An answer that was asked for before the change stays there until its TTL is over, which is at least 10 minutes at Porkbun.
- A network that sends all DNS to a server of its own gives that server's answers instead. Fleet cannot see that.

## Porkbun

DNS records. Tested on 2026-12-30 with API version 3.161, against a real domain. Documentation: `https://porkbun.com/llms-full.txt`
and the OpenAPI file `https://porkbun.com/api/json/v3/spec`. The answer header `X-API-Version` has the version.

| | |
|---|---|
| Address | `https://api-ipv4.porkbun.com/api/json/v3`. **Differs from the spec**, which has `api.porkbun.com` |
| Login | Headers `X-API-Key` and `X-Secret-API-Key` |
| Key | Permission `dns` (`read` is always included), only the domains that Fleet manages, and only the address of the Fleet host |
| Limits | 20 requests in 2 seconds for each key, 429 with `Retry-After` in seconds. The headers said `X-RateLimit-Mode: observe`, so it was only counted |

| Purpose | Call |
|---|---|
| Test the key, and learn its permissions and the address Porkbun sees | `GET ping` |
| Domains | `GET domain/listAll?start=0`, up to 1000 in an answer |
| Before the first change to a domain, and with each reading of a managed one | `GET dns/preflight/{domain}`. Fleet uses only the check `nameservers-ours` and what is a `blocker` |
| All records | `GET dns/retrieve/{domain}` |
| Create, change, delete | `POST dns/create/{domain}`, `POST dns/edit/{domain}/{id}`, `POST dns/delete/{domain}/{id}` |

**Why the IPv4 host:** `api.porkbun.com` also has IPv6 addresses. A key that is limited to the machine's IPv4 address would
then be refused whenever a connection happens to use IPv6. A machine without IPv4 cannot use the default.

How the client behaves:

- Each attempt has 10 seconds. It tries 3 times when there is no answer, on 429, on a 5xx, and when the answer says `retryable`.
  It waits 1 and 2 seconds, or what `Retry-After` says. When that is over 30 seconds it gives up.
- Every change has an `Idempotency-Key`, the same one for each attempt. Porkbun then repeats its first answer for 24 hours
  instead of making the change again. Seen for `dns/create`.
- `isTemporary` is true when the same request can work later.
- `DnsProviderError.wasRefused` is true only when every attempt was answered with a refusal. False means that the change
  may have been made.
- The message of an error is for the owner. For an answer in another form it names the field and not the content.

The preview of the names only reads, with `dns/retrieve` from `web`, and gives up after 8 seconds, which includes the repeated attempts.
**Differs from the spec,** which wants `dryRun` for the review: how Porkbun answers it was never tested, and a preview that is taken for a change would change real records.
So what only Porkbun knows, such as nameservers that are elsewhere, is seen when the job runs.

Surprises:

- **Content is kept as it was sent.** `2001:0DB8:0:0::0010` comes back as `2001:0db8:0:0::0010`. Compare addresses, not text.
- `dns/create` answers with the ID as a number, everything else has it as text. TTL and priority are text too.
- A name in an answer includes the domain. In a request it must not.
- A second record with the same meaning is refused, with `CREATE_ERROR_WE_WERE_UNABLE_TO_CREATE_THE_DNS_RECORD` and not with the
  documented `DUPLICATE_RECORD`. That was with an IPv6 address in another spelling.
- Wrong keys give the code `INVALID_API_KEYS`. The documentation has `INVALID_API_KEYS_001`. Keys that do not look like keys got
  a page of HTML instead of JSON.
- `dns/edit` keeps the TTL and the notes when they are left out, and says the same of the priority (from the documentation). The ID stays the same. An empty `name` is the bare domain.
- `dns/retrieve` lists NS records of the domain itself, although the documentation says it leaves them out.
- Changes are accepted for a domain whose nameservers are elsewhere, and have no effect. Porkbun says so in `warnings`
  (from the documentation, not seen).
- The priority is `"0"` for A and CNAME records, and null for NS. Fleet keeps it only for MX and SRV.
- A CNAME comes back with the dot at the end when it was sent with one, and without it otherwise.
- Host names, and the values of CAA records, come back in lower case. TXT and SRV come back as they were sent.
- A change is at Porkbun's nameservers after about 3.5 seconds.
- A single backslash in a TXT record is lost in DNS, although Porkbun shows it. Two of them give one.
- Many refusals say only "We were unable to create the DNS record". Fleet then says what it sent, with the whole name, and that Porkbun gives no reason.
- SOA records and the NS records of the domain cannot be changed, and a domain can have 2,500 records (both from the documentation).
- A key that starts with `pk1_sb_` belongs to Porkbun's sandbox and sees no real domain.

Not tested: a key limited to an address, API access switched off, and reaching the limit.

After a change to a record that is no address, Fleet reads it again and keeps the spelling of Porkbun.

## GitHub releases and signatures

No login. Tested: cosign 3.1.7, REST API version 2022-11-28. The app makes only the first call, from the worker once a day and
from `web` with **Check now**. It has 10 seconds. The answer, or that it failed, is saved in the setting `fleet_releases`.
The `fleet` program on the machine makes the others.

| Purpose | Call |
|---|---|
| List releases, once a day and on demand | `GET https://api.github.com/repos/<repository>/releases?per_page=30` |
| Description of a release and its signature | `https://github.com/<repository>/releases/download/vX.Y.Z/fleet-release.json` and `.sigstore.json` |
| Check the description | `cosign verify-blob --bundle <file> --certificate-identity <workflow at tag> --certificate-oidc-issuer https://token.actions.githubusercontent.com` |
| Check an image | `cosign verify` with the same signer and `ghcr.io/<repository>@sha256:...` |

- Without a login GitHub allows 60 calls per hour and address.
- cosign fetches Sigstore's trusted keys on first use and keeps them in `/var/lib/fleet/updater/sigstore`.
- The package on GitHub's registry must be public, or the machine cannot pull it.
- The signature of an image is stored in the registry next to it.

## Tailscale

Tested: client 1.106.6 on Linux, API v2.

### Commands and endpoints used

| Purpose | Call |
|---|---|
| Join | `tailscale up --auth-key=file:/run/ts.key --ssh --hostname=atlas`. The `file:` form keeps the key out of `ps` |
| Key for one new machine, made by the worker. `web` makes the same with 3600 seconds for joining by hand | `POST /oauth/token`, then `POST /tailnet/-/keys` with `reusable: false`, `preauthorized: true`, `tags: ["tag:server"]`, `expirySeconds: 900`. The client needs scope `auth_keys` and that tag |
| Publish on the machine's own name | `tailscale serve --bg --https=443 http://127.0.0.1:PORT`. Fleet uses 8443 and 8444 instead: "Publishing on the tailnet" in `docs/bootstrap.md` says why |
| Publish as a Service | `tailscale serve --service=svc:fleet --https=443 http://127.0.0.1:PORT` |
| Stop hosting a Service | `tailscale serve drain svc:fleet`, then `tailscale serve clear svc:fleet` |
| List, create or change, delete a Service | `GET /tailnet/-/services`, `PUT` and `DELETE /tailnet/-/services/svc:fleet` |
| Hosts of a Service | `GET /tailnet/-/services/svc:fleet/devices` |
| Approve a host | `POST /tailnet/-/services/svc:fleet/device/{nodeId}/approved` with `{"approved":true}` |
| Is HTTPS enabled | `GET /tailnet/-/settings`, field `httpsEnabled`. On a machine: `CertDomains` in `tailscale status --json` |
| The public address of a home, asked on its gateway | `tailscale netcheck --format=json-line`: one line of JSON. Fleet reads only `GlobalV4`, in the form `192.0.2.7:41641`. It is empty without UDP to the relays |
| Test of the client | The token, then a key with `ephemeral: true` and `expirySeconds: 1`, `DELETE /tailnet/-/keys/{id}`, and `GET /tailnet/-/devices` |

### The rule for Tailscale SSH

For a machine that joined by hand, Fleet logs in the first time through Tailscale SSH. The owner adds this to `ssh` in the policy
file. Fleet never changes the policy, and shows the rule in Settings and after a refused login. The text is `tailscaleSshRule`
in `src/shared/integrations.ts`:

```json
{
  "action": "accept",
  "src":    ["tag:fleet"],
  "dst":    ["tag:server"],
  "users":  ["root"],
},
```

- The Fleet host needs `tag:fleet`. The new machine needs `tag:server`: the key in the command brings it, and the commands to
  type ask for it with `--advertise-tags`, which works only for an owner of the tag in the policy.
- The network rules of the policy (`grants` or `acls`) must also let `tag:fleet` reach `tag:server`.
- **`accept`, not `check`.** With `check`, Tailscale waits until somebody approves the login in a browser.
- The login uses the SSH method `none`, so plain `ssh` works, and `ssh-keyscan` reads the host key of the machine.
- Traffic of a container is rewritten to the address of the Fleet host, so Tailscale sees that machine and its tag.
- Without the rule: `tailscale: tailnet policy does not permit you to SSH to this node`, and ssh ends with 255.
- When `tailscaled` starts again, the connection ends, but a command that runs on the machine goes on.

### Reading the devices

`GET /tailnet/-/devices`, every 5 minutes, with the scope `devices:core:read` ("Devices, Core: Read"). **Written after Tailscale's description of the API, read on 2026-12-31, and never tried with a real list,** because the
client of the owner does not have the scope yet. `madeUpDevices` in `tests/recorded/tailscale.json` is invented after that description. Replace it with a recorded answer, without real names, when there is one.

| Field | What Fleet makes of it |
|---|---|
| `nodeId` | The ID in `integration_link`. A new installation gives another one |
| `name` | The name, up to the first dot. It has the `-1` of a second device. `hostname` is what the device calls itself, and is not used |
| `connectedToControl` | Online or not. Missing counts as "does not say", and not as offline |
| `lastSeen` | Left out while the device is connected |
| `expires`, `keyExpiryDisabled` | The end of the key. A year 1 means none, and so does `keyExpiryDisabled` |
| `isExternal`, `authorized` | Shared by somebody else, or not approved. Such a device is never found by its name |

- Each request has 10 seconds, and is tried again after 1 and 4 seconds when Tailscale does not answer or has a fault. A refusal is not tried again.
- Without a client the poll does nothing. Without the scope it fails with the sentence that says what to add, on Discovered and in Settings.
- Text of a device is cut to 200 characters, and control characters are taken out.

### What a refusal of the API looks like

Tested on 2026-12-30, recorded in `tests/recorded/tailscale.json`:

| Wrong | Answer |
|---|---|
| ID or secret | 401 `API token invalid` for the token |
| Tag that the client may not use | 400 `requested tags [...] are invalid or not permitted` |
| Missing scope | **404 `not found`,** and not 403. Fleet takes both for a missing scope |

- A deleted key can still be read by its ID, with `revoked` and `invalid: true`.
- The scopes are `auth_keys` ("Auth Keys: Write") and `devices:core:read` ("Devices, Core: Read"). The second one is only noted when
  it is missing, because machines can be added without it.

Create body: `{"name":"svc:fleet","ports":["tcp:443"]}`. On a change, send back both existing `addrs`.

**Permissions.** The API schema asks for OAuth scope `services:read` to list, `services` to change a Service, and
`services` plus `devices:core` for hosts and approval. The test client had broader scopes, so this minimum is
from the documentation, not proven.

### What to know

- **HTTPS must be enabled for the tailnet first, by the owner.** While it is off, `tailscale serve --https`
  prints a link and **waits forever**. Check `CertDomains` before calling it, and set a time limit. HTTPS is tested for the
  machine's own name. The tests of a Service ran over `--http=80` only.
- **A Service works without `autoApprovers`.** One API call approves the host. The order does not matter: the
  machine may advertise before the Service exists.
- **The ports in the Service must match what the host serves.** With `tcp:80` and `tcp:443` defined and only 80
  served, the host stayed `partially-configured`, its address was never routed, and every client timed out.
  Wait for `configured: ready`, not only for the approval.
- Clients need no `--accept-routes` (1.94 or newer).
- **Serve on the machine's own name takes the port from Docker.** `tailscaled` opens a real listener on the
  Tailscale address. If it holds 443, Docker cannot publish `0.0.0.0:443` ("address already in use"), so Traefik
  does not start and Dokploy's installer stops. In the other order Serve still answers other tailnet devices,
  but requests from the machine itself reach Traefik. **A Service opens no listener and does not collide.**
- `tailscale serve status --json` answers `{}` without Serve (seen with 1.106.6). `fleet-audit` reads the ports from `TCP`, also below `Foreground`, which is
  for a command that still runs in a terminal. `Services` is left out, because those have addresses of their own.
- To take part as a Service host, a device must have a tag.
- **Tailscale's install script stops on a Proxmox node without a subscription,** because `apt-get update` fails with 401 from
  `enterprise.proxmox.com`. By then the script has added its own source and apt has read it, so the join command for a node
  goes on with `|| apt-get install -y tailscale`. It changes no source of Proxmox. Tested on 9.3.1 on 2026-12-30. The
  commands are in `src/components/bootstrap/setupCommands.ts`, and `guides.test.ts` compares the guides with them.
- **`100.100.100.100` answers SERVFAIL for public names on a machine with `systemd-resolved` when the tailnet has no global
  nameserver,** except on clouds that Tailscale recognizes (`cloudHostFallback` in its source, 1.106.6). Seen on a virtual
  machine on Proxmox on 2026-12-30.

## Pulse

Tested: 6.11.1, on disposable machines with Ubuntu 24.04 and Debian 13 on 2026-12-31. 6.12.0 was only a release candidate.

| | |
|---|---|
| Image | `rcourtman/pulse:6.11.1@sha256:31571c65f479726000aeaffcf1ae17f881f4f79b1d9b71766471a4e93e02bbf4`, about 400 MB. Its data is in `/data`, the port is 7655 |
| Agent, x86_64 | `pulse-agent-linux-amd64` of the release `v6.11.1` at `github.com/rcourtman/Pulse`, `sha256:45d8664d533374d230305713eb0da0f0954f0e19a2681731a73f303de7e5b5c2` |
| Agent, aarch64 | `pulse-agent-linux-arm64`, `sha256:f7198310109e6b8cc1b78f6b93f82346e6bf647f46e0f46e2f25fea634116b33`. Never tried on such a machine |
| Memory | Server: 26 MB after some minutes with two agents, with a limit of 2 GB. Agent: 15 to 18 MB |

### Calls

Header `X-API-Token`. The first setup and the list of tokens on the machine use the name and password of the admin instead.

| Purpose | Call |
|---|---|
| Does it run | `GET /api/health`, without a login |
| First setup without a browser | `docker exec fleet-pulse /app/pulse bootstrap-token`, then `POST /api/security/quick-setup` with the header `X-Setup-Token` and `{username,password,apiToken}`. A second time answers 401. It always leaves a token "Primary token" with the scope `*`, which `fleet-pulse` deletes |
| Tokens | `POST /api/security/tokens` `{name,scopes}` gives `{token,record:{id}}`, the token only once. `GET` gives `{tokens:[...]}`, `DELETE /api/security/tokens/<id>` 204 |
| State of all machines | `GET /api/resources?type=agent&limit=100&page=N`, with `meta.totalPages` |
| What is wrong now | `GET /api/alerts/active` |
| Proxmox nodes | `GET`, `POST /api/config/nodes`, `PUT /api/config/nodes/<id>` with `{type:"pve",name,host,tokenName,tokenValue,verifySSL,fingerprint}` |

| Token | Scopes | Where |
|---|---|---|
| `fleet-read` | `monitoring:read` | Fleet, for the poll |
| `fleet-setup` | `settings:read`, `settings:write`, `agent:report`, `docker:report` | Fleet, to make the tokens of agents and to add nodes. A token can give only scopes that it has itself |
| `fleet-agent-<id of the machine>`, `fleet-agent-central` | `agent:report`, `docker:report` | One machine each. Pulse binds a token to the first agent that reports containers with it, so two machines cannot share one |

A wrong token: 401 with plain text. A missing scope: 403 `{"error":"missing_scope","requiredScope":"..."}`.

### What the answers look like

`tests/recorded/pulse.json` is a recorded answer with example names.

- **`/api/state` has no `hosts` and no `nodes` any more.** The spec was written after an older version. `/api/resources` has everything.
- **A machine is an item of type `agent`.** Containers are `app-container`, guests of Proxmox `vm` and `system-container`. A Proxmox node is an `agent` too, with a part `proxmox`. That is from the source of Pulse: no real node was connected.
- CPU, memory and disk are in `metrics`. Capacity, uptime, addresses and interfaces are in `agent`. The disk is the one of `/`.
- **Traffic is a counter for each interface since the start of the machine,** `rxBytes` and `txBytes`, left out when it is 0. A Proxmox node has only rates and no counters.
- **A machine that stopped keeps its last values.** Its source is `stale` after about 40 seconds and it is `offline` after about 165. Fleet then shows it as offline without values.
- One stopped agent gives two alerts, `host-offline` and `docker-host-offline`.
- Pulse kept one entry for a machine that got another machine ID and an empty state of the agent. If it ever shows one twice, `leaveOutReplaced` leaves out the offline one when an online one has the same address on the tailnet.

### Containers

`GET /api/resources?type=app-container&limit=100&page=N`, read by `src/server/integrations/pulseContainers.ts`, at most 100 pages. Recorded in `tests/recorded/pulseContainers.json`.

- `parentId` is the `id` of the machine's item. That item has `docker.containerCount`, so Fleet sees when containers are missing in the list. The apps of TrueNAS have the same type and a parent without `docker`.
- **`docker.containerState` is the state** (`running`, `exited`, `created`, `paused`, `restarting`). `status` is not: it is `warning` for a container that runs on a machine that is silent.
- `docker.labels` has `com.docker.swarm.service.name`, and `docker.composeProject` the project. The other labels can hold passwords, and Fleet reads none of them. Environment variables are not in the answer.
- `metrics.cpu.value` is in percent of the whole machine, and `docker.cpuRawPercent` of one processor. **`metrics.cpu.percent` is left out when it is 0**, and a container that just started has 0 too.
- **When the agent stops, every container keeps its state and its numbers.** Only `lastSeen` stays behind, and `sourceStatus.docker.status` becomes `stale`. Fleet goes by `lastSeen`.
- Swarm keeps the stopped containers of earlier starts, so an application that was restarted has one that runs and others that do not.

### What Pulse says about a TrueNAS system

Asked with the token `fleet-read`. Measured with Pulse 6.11.1 and TrueNAS 25.10.10, connected as in section 8 of the spec: a user with "Readonly Admin", its key, and the fingerprint. `R` is `GET /api/resources?source=truenas` and `system` is its item of the type `agent`. `src/server/integrations/pulseTrueNas.ts` reads all of it, and `tests/recorded/pulseTrueNas.json` has the answers for a healthy, a degraded and a lost pool.

| Item | Endpoint | Field |
|---|---|---|
| CPU | `R&type=agent` | `metrics.cpu.percent`, left out at 0. Threads: `agent.cpuCount`. The model of the processor: **Pulse does not return it** |
| RAM, and the ZFS cache apart | `R&type=agent` | `agent.memory.total`, `used` (without the cache), `free`, and `cache` (the cache of ZFS) |
| Version | `R&type=agent` | `truenas.version`, the same as `agent.osVersion` |
| Uptime | `R&type=agent` | `agent.uptimeSeconds`, counted from `lastSeen` |
| Pools: capacity | `R&type=storage&tags=pool` | `metrics.disk.used` and `total` |
| Pools: state | `R&type=storage&tags=pool` | `storage.zfsPoolState`, `storage.poolHealth.severity`, the reason in `storage.zfsPool.status`, a scrub in `storage.zfsPool.scanDetails`. The pool of TrueNAS itself has the tag `boot-pool` |
| Disks: health | `R&type=physical_disk`, and the pools | `physicalDisk.health`, `storageState`, `model`, `serial`, `sizeBytes`. Errors and disks that are gone are only in `storage.zfsPool.devices[]` of the pool: `state`, `readErrors`, `writeErrors`, `checksumErrors` |
| Disks: temperature | `R&type=physical_disk` | `physicalDisk.temperature`, 0 when unknown. Only 0 was seen, because virtual disks have none |
| Alerts of TrueNAS | `R&type=agent` | `incidents[]`: `nativeSeverity` (the level), `code`, `source`, `summary`, `startedAt`. One without `nativeSeverity` is of Pulse itself. One that was dismissed in TrueNAS is left out |
| Results of replications | `GET /api/recovery/points?provider=truenas&kind=backup&mode=remote&limit=500` | `data[].details.taskName`, `lastState`, `lastError`, and `completedAt`. One for each run, kept 90 days. `details.connectionId` is `agent.agentId` of the system. Whether a replication is off or never ran: **Pulse does not return it** |
| Stopped services | `R&type=agent` | `truenas.services[]`: `service`, `enabled`, `state` |
| Apps | `R&type=app-container` | `truenas.app`: `name`, `state`, `upgradeAvailable`, `usedPorts[].hostPorts[].hostPort` |
| Virtual machines | `R&type=vm` | `truenas.vm`: `name`, `state`. No address, disk or size |
| Waiting update of TrueNAS | none | **Pulse does not return it.** Only `upgradeAvailable` of apps |
| What the key may do | none | **Pulse does not return it** |
| Address of the system | none | **Pulse does not return it.** Only `identity.hostnames` |

- `parentId` ties a pool, an app or a virtual machine to the system, and a disk to its pool.
- **"TLS fingerprint" alone does not work with the certificate that TrueNAS made itself:** Pulse refuses it, because it names no address. "Skip TLS verification" must be on too. Pulse then still compares the fingerprint, and refuses another one ("fingerprint mismatch"). Both were tried.
- Pulse asks TrueNAS every 60 seconds. Pools, disks and alerts come all or not at all. When it could not read apps or virtual machines, its list is simply empty.
- **When TrueNAS is off, all values stay as they were,** the status stays `warning`, and `sourceStatus.truenas.status` is `stale`. Seen for 5 minutes. Only `lastSeen` tells, so Fleet uses that.
- **A replication that was deleted after it failed stays in Pulse as failed for 90 days.** TrueNAS ends its own alert, so Fleet shows a failed run only while that alert is there.
- A pool that lost all its disks is `SUSPENDED` and not `FAULTED`. The first disk that is gone is in no answer but the one of the pool, by the ID of its partition.
- Fleet's token `fleet-setup` can add and test a connection too (`POST /api/truenas/connections`, `/test`). The setup of a TrueNAS system does this: see "The setup with a temporary key".

### What to know

- **The agent's script of Pulse is not used.** It takes the newest version and sets up updates of its own. The role installs one program with a checksum.
- **The least-privilege profile gives no CPU and memory of containers,** so it is not used. The agent runs as its own user in the group of Docker, which could do as much as root, with `--command-authority monitoring-only`.
- `--disable-docker-update-checks` and `--disable-registry-credentials` keep it from asking registries.
- **A container cannot reach what Tailscale Serve publishes on its own machine.** Without a firewall the connection is refused, with UFW it times out. So the worker goes to Pulse through a socket on the address of the machine in its own network: see "Role: tailnet_services" in `docs/bootstrap.md`. A program on the machine itself does reach a Service that the machine hosts.
- The first request to a new name of Serve takes some seconds, because Tailscale gets the certificate then.
- `PULSE_TELEMETRY=false` and `PULSE_DISABLE_AUTO_UPDATE=true` are set.

## Proxmox

Tested: Proxmox VE 9.3.1. No client in the app. The setup of a node makes an account for reading, over SSH with `pveum`
(`src/worker/setUpProxmoxNode/apiToken.ts`), which the step `pulse` gives to Pulse. Fleet itself reads the node over SSH: see "Reading Proxmox nodes" in `docs/architecture.md`.

| | |
|---|---|
| Account | `fleet@pve`, without a password, with the comment "Read-only account of Fleet". The step stops when the account exists with another comment |
| Token | `fleet@pve!fleet-<node>`, with privilege separation. Nodes of a cluster share the account, and each has its own secret in Fleet |
| Permissions on `/`, for both | The role `PVEAuditor`, and `FleetMonitor` with `Sys.Audit`, `VM.GuestAgent.Audit` and `Datastore.Audit` |

The permissions are those of Pulse's own setup script, version 6.11.1 of `rcourtman/Pulse`, looked up on 2026-12-30, without what only backups need.

- **The secret is shown once, by Proxmox.** It is locked into `proxmox-<id of the machine>`, beside the other keys of outside services. When it is lost or refused, the next run
  makes a new token.
- **The step reads its own permissions back** and fails when one does not end in `.Audit`.
- With privilege separation a token has only what both it and its account have, so both get the roles.

## TrueNAS

Fleet reads TrueNAS through Pulse and needs no key of its own: see "What Pulse says about a TrueNAS system" above. The rest of this section is about **the direct reader, an extra that goes beyond the spec.** It runs only for a system whose key the owner entered in Fleet. Only it gives: a waiting update of TrueNAS, the model of the processor, replications that are off or never ran, what the key may do, and an answer while Pulse is off.

Tested: 25.10.10 and 27.0.1, on virtual machines on 2026-12-31. Fleet needs 25.04 or newer, which has the API below. The REST API is deprecated since 25.04 and gone in 27, so Fleet does not use it. In 28, `auth.login_with_api_key` goes too; Fleet uses `auth.login_ex`.

| | |
|---|---|
| Address | `wss://<address>:<port>/api/current`, JSON-RPC 2.0. An older version answers 404 |
| Login | `auth.login_ex` with `{mechanism:"API_KEY_PLAIN",username,api_key}`. `response_type` is `SUCCESS`, `AUTH_ERR` (wrong key, revoked key and wrong user look the same), `EXPIRED`, `OTP_REQUIRED` or `REDIRECT` |
| Read | `system.info`, `auth.me`, `pool.query`, `boot.get_state`, `disk.query` with `extra.pools`, `disk.temperatures`, `alert.list`, `replication.query`, `service.query`, `app.query`, `vm.query`, `update.status` |
| Use of CPU and memory | `core.subscribe` to `reporting.realtime`, one message every 2 seconds. Fleet takes the first |
| Errors | `-32001` with `data.errname` and `data.reason`, such as `[EACCES] Not authorized`. `-32000` for too many calls at once |

- **What a key can do is what its user can do.** The user needs the role `READONLY_ADMIN` ("Readonly Admin"). Tried with it: everything above works; starting a scrub, stopping a service, changing a user, restarting, updating and dismissing an alert are refused. **It can still make more keys for its own user.**
- A full administrator has roles in `auth.me` that do not end in `_READ`. Fleet then warns.
- **The memory that ZFS uses as a cache counts as used** in TrueNAS. Fleet shows it apart.
- **Names such as `sda` change with a restart.** Findings use the serial number.
- With a disk of a mirror offline: the pool is `DEGRADED` at once, and TrueNAS's own alert `VolumeStatus` comes about a minute later. Alert texts have HTML, which Fleet takes out.
- **The certificate** made by TrueNAS is for `localhost` and lasts about 13 months. After an installation it changed once within the first minutes, and then not with a restart.
- `tests/recorded/trueNas.json` has the answers of TrueNAS.

### The setup with a temporary key

Measured with TrueNAS 25.10.10, its app `tailscale` 1.4.38, Pulse 6.11.1 and a real tailnet on 2026-12-31. The calls are in `planSetup.ts` and `setUpTrueNas.ts` in `src/worker/trueNas/`.

| What | Call | What to know |
|---|---|---|
| Is it a full administrator | `auth.me` | `privilege.roles.$set` has `FULL_ADMIN` |
| Can apps be installed | `docker.config`, `docker.status`, `catalog.get_app_details` | Without a pool for apps `pool` is null, the status `UNCONFIGURED`, and the catalog has no app at all (`ENOENT`) |
| Install the app | `app.create`, then `core.get_jobs` | A job of TrueNAS that goes on when the connection ends. The app is in the train `community`. It is `DEPLOYING` until it has joined, and then `RUNNING` |
| The user | `user.create` with `group` of `truenas_readonly_administrators` | Has exactly the role `READONLY_ADMIN`. Its key works with `password_disabled` |
| Its key | `api_key.create` | Names are unique in the whole system |
| Give it to Pulse | `POST /api/truenas/connections/test`, then `POST /api/truenas/connections` or `PUT .../<id>`, then `POST .../<id>/test` | A test that cannot connect answers 400. Pulse gives up after 10 seconds |
| Send the logs | `system.advanced.config`, `system.advanced.update` | `syslogservers`: at most two of `{host: "<address>:<port>", transport: "UDP", "TCP" or "TLS", tls_certificate}`, **replaced as a whole**. `syslog_audit` adds the audit logs, for all of them. Both are empty and off at first |
| Which session is this | `auth.sessions` with `[["current", "=", true]]` | Its `id` is `TNAUDIT.sess` in the lines of the audit log about this login |
| Delete the temporary key | `api_key.delete`, then a new login | The number before the first `-` of a key is its ID |

- `GET /api/truenas/connections` returns `fingerprint`, `insecureSkipVerify` and `username` of each connection, with the key hidden. Pulse compares the fingerprint only when `insecureSkipVerify` is true, so one that differs says nothing without it.
- **An open connection goes on working after its key was deleted.** Only a new login is refused, with `AUTH_ERR`.
- When a key is deleted at the same moment as a login, TrueNAS can answer with an error of its own code in place of `AUTH_ERR`. The next login is refused as usual.
- **`api_key.query` returns the hash of every key** unless `select` leaves it out. `app.config` returns the Tailscale key in plain text, `core.get_jobs` hides it.
- **A deletion that TrueNAS has confirmed can be undone by a loss of power.** Turned off right after its answer to `api_key.delete`, it started again with the key, which worked. Seen once.
- After TrueNAS was turned off during `app.create`, the app is not listed, but the next `app.create` fails with `[Errno 17] File exists`. That failure removes the leftovers, and the one after it works. Seen twice.
- **`tailscale0` is in no answer about interfaces.** So Fleet proves the join by reaching TrueNAS at its Tailscale address with the same certificate.
- A user that is deleted leaves its keys behind, revoked and without a user name.
- About 20 logins in a short time are refused for a while (`EBUSY Rate Limit Exceeded`).
- **Two entries with the same address are refused,** also with another transport, and so are three. A refused change leaves everything as it was. Before 25.10 there was one field `syslogserver` with a text, as its documentation says; that was not tried.
- The change works at once, without a restart of TrueNAS. The audit log hides the secrets of a call (`"********"`).
- The app gets its key as every machine does: from the Tailscale client in Fleet, with `tag:server`, for one use and 15 minutes. The policy must let the Fleet host reach `tag:server` on the web port of TrueNAS, because Pulse runs there.

## SFTP storage

Measured on 2026-12-31 with OpenSSH 10.0 (`internal-sftp` in a `ChrootDirectory`, with and without `-R`) and a server made with Paramiko. The protocol is [version 3](https://datatracker.ietf.org/doc/html/draft-ietf-secsh-filexfer-02).

| Request | For |
|---|---|
| `INIT` | The version and the extensions |
| `OPENDIR`, `READDIR`, `CLOSE` | The names, sizes, times and permissions in a folder |
| `EXTENDED` with `statvfs@openssh.com` | The space. Paramiko does not have it |

- **`internal-sftp -R` does not offer `posix-rename@openssh.com`.** Its log says "refusing to advertise disallowed extension". Together with `limits@openssh.com`, which shows a version since 8.5, this tells a login that can only read from others.
- **In a `ChrootDirectory` the owner of a file is a number,** because the server finds no list of users there.
- **OpenSSH slows down an address that connects without logging in** (`PerSourcePenalties`), for a second after each time the fingerprint was read. It then hangs up before the login.
- **`ssh -E` separates its own messages from the greeting** and from standard error of the server, which both stay on standard error. Debug and disconnect messages of the server still get into that file, and can have line breaks. `LocalCommand` runs only after the login. Seen with OpenSSH 10.0 in eight cases.
- **After an expired password OpenSSH accepts the login** and then ends without a word and without SFTP.
- **The program `sftp` is not used:** in batch mode it prints a line break in a name as it is.

## Dokploy

Tested: v0.32.1 on Docker 29.10.2 that was already there, installed by `https://dokploy.com/install.sh` and by the
`dokploy_panel` role.

| Image | Digest |
|---|---|
| `dokploy/dokploy:v0.32.1` | `sha256:3e16e49fa2abc8419c4cf1892df2ee730c642b2e02cff6a85cc42b60fbfd5a44` |
| `postgres:16` | `sha256:8c56a5f8982cf54400049fdfa1887ac6c3894f9a3c2e1c96646a69a7b9751084` |
| `traefik:v3.8.3` | `sha256:1b619d8d1a5b81c0669c88bb131d09e8fbf578f5105e6d4bc516121ef7db0a09` |
| `dokploy/agent:latest` | `sha256:5ff1d7498309f5b8f34ad91222f322a40e4a46d95218617bbd2489082a590712` |

### What the installer does

In order: installs Docker 28.5.0 and holds its packages, **only if Docker is missing**; runs
`docker swarm leave --force`, then `docker swarm init`; creates the attachable overlay network `dokploy-network`;
makes `/etc/dokploy`; stores two Swarm secrets (`dokploy_postgres_password`, `dokploy_auth_secret`); starts the
Swarm services `dokploy-postgres` and `dokploy` and the plain container `dokploy-traefik`; adds
`dokploy-traefik.service` and `.timer`. There is no Redis. It publishes 3000, 80, 443/tcp and 443/udp on every
address, and Swarm listens on 2377, 7946 and 4789.

The `dokploy_panel` role does these steps itself and never runs the script. `docs/bootstrap.md` says why. Useful to know
when working on it:

- **Whoever opens a new panel first becomes its admin**, so the firewall comes first. See `docs/security.md`.
- **The Swarm advertises `127.0.0.1`.** The script's default is the first private address, or else the public one, and
  Swarm depends on that address later. Localhost is enough for one node, and it survived a restart.
- Dokploy writes `/etc/dokploy/traefik/traefik.yml` when it starts. Traefik cannot start before that.
- The health check is `GET /api/health` on port 3000, without a login.
- **Update** with `docker service update --image dokploy/dokploy:<version>@<digest> dokploy`, which is what the
  script's own `update` does. Read from the script, not tested.

### Calls

`https://docs.dokploy.com/docs/api`. Header `x-api-key`. Reads are `GET /api/<name>?x=y`, writes are
`POST /api/<name>` with JSON.

| Purpose | Call |
|---|---|
| First admin, no browser needed | `POST auth/sign-up/email` `{email,password,name,lastName}`. Refused once an admin exists |
| Sign in | `POST auth/sign-in/email`, keep the cookie. `Origin` must match the address used, or it answers 403 |
| Organization ID | `GET auth/get-session`, field `session.activeOrganizationId` |
| API key | `POST user.createApiKey` `{name,metadata:{organizationId},rateLimitEnabled:false}`. The key is shown once, in `key` |
| SSH key | `POST sshKey.generate` `{type:"ed25519"}`, then `POST sshKey.create` `{name,description,privateKey,publicKey,organizationId}` |
| Add a server | `POST server.create` `{name,description,ipAddress,port:5822,username,sshKeyId,serverType:"deploy",enableDockerCleanup:false}` |
| Change a server | `POST server.update` `{serverId,name,ipAddress,port,username,sshKeyId,serverType,enableDockerCleanup}`. All but the last are required |
| Test the connection | `GET server.checkConnection?serverId=` |
| Set up, read the log, check the result | `POST server.setup` `{serverId}`, `GET server.setupLog?serverId=`, `GET server.validate?serverId=` |
| Deploy an image | `project.create`, `application.create` (with `environmentId` and `serverId`), `application.saveDockerProvider`, `domain.create`, `application.deploy` |
| Status | `GET application.one?applicationId=`, field `applicationStatus` |
| Run a Compose file | `project.create` `{name,description}` gives `project` and `environment`. `compose.create` `{name,composeType:"docker-compose",environmentId,appName}`, then `compose.update` `{composeId,sourceType:"raw",composeFile,composePath}` (without it the source is GitHub) and `compose.deploy` `{composeId}`, which answers before it begins. `compose.one?composeId=` has `deployments[]` with `deploymentId` and `status` (`running`, `done`, `error`) |
| Compose files that exist | `project.all`, in `environments[].compose[]` with `composeId`, `name` and `composeStatus` |

- The page of a service in the panel is `/project/<projectId>?environmentId=<id>&service=<id>`. The address of older versions, `/dashboard/project/…/services/…`, leads there with 307.
- **`server.setup` answers `true` even when it failed.** With sudo taken away, the script stopped at its first
  step and the call still returned `true`, with "Setup Server: ✅" in the log. Decide from `server.validate`:
  Docker, Traefik, Swarm, network and main directory all present, and `privilegeMode` `sudo` or `root`.
- `server.setup` answers only when it is done: 17 to 36 seconds here with Docker already installed. Node's `fetch` gives up after 5 minutes without an answer, so Fleet waits 4, and then asks `server.validate` while Dokploy goes on.
- A service keeps the status of the deployment before until the new one begins. Compare the `deploymentId`s from before and after (`listDeployments`).
- **`server.update` without `enableDockerCleanup` turns it on**, also when it was off. Send it back each time.
- Dokploy accepts a second server with the same address, and answers 200.
- For a machine that it cannot reach, `server.validate` answers 400 and `server.setup` answers 200 with the body `false`, both after 20 seconds.
- `sshKey.create` answers with the private key too.
- `enableDockerCleanup` defaults to true, which schedules image cleanup on the machine.
- The first request after a deploy can get "Bad Gateway" for a second or two.

### Read-only key: differs from the spec

A key with `access:{"type":"readOnly","resources":null}` cannot write, but it also **cannot call `server.all` or
`server.getServices`** ("You are not allowed to access resource: server"). The spec polls those with a read-only
key. What such a key can read:

- `server.withSSHKey`: ID, name and address of each server **that has an SSH key**. One without a key is only in `server.all`, which needs a full key. Ask that before you add a server, or an address can be there twice
- `project.all`: services with their status, without the server
- `application.one`, `compose.one` and the same for each kind of database: `serverId` (null for Dokploy's own server), `appName`, and `domains`, which databases do not have

**Secrets in these answers are `[redacted]` for such a key** (tried on 2027-01-01 with v0.32.1): `env`, `buildArgs`, `buildSecrets`, `composeFile`, `databasePassword` and the token of the agent. A full key gets them in clear. On 2026-12-29
we wrote that the read-only key gets them too. Fleet does not rely on the difference.

So the read-only key is enough for all reading. `tests/recorded/dokploy.json` has the answers to both keys, and `tests/fakeDokploy.ts` plays them.

- `project.all` has no `appName`, no server and no domains, so each new service needs a question of its own.
- In the panel: the part **API keys**, **Add API key**, with the access **Read-only** or **Full access**, and **Create key**. The rate limit is off unless it is turned on. Read from the texts in the image of v0.32.1, not clicked through.
- Every write answers 403 to a read-only key, and `server.all` and `sshKey.all` answer 401. To learn whether a key can change something, Fleet sends `project.create` with `{}`: a read-only key gets 403 before the request is read, a full one 400 because the name is missing. Nothing is made.
- A service that is gone answers 404. A wrong key answers 401.
- Dokploy adds letters of its own to `appName`, such as `shop-web-j9fqef`. Containers of an application have the label `com.docker.swarm.service.name` with that name, those of Compose `com.docker.compose.project`.

### Certificates

Tried on 2027-01-02 with v0.32.1 and Traefik v3.8.3, on Dokploy's own server and on a remote one over SSH, in containers. The client of Fleet made, replaced and removed a certificate on both.

| Purpose | Call |
|---|---|
| List | `GET certificates.all`. Full key only: a read-only key gets 401 |
| Make | `POST certificates.create` `{name,certificateData,privateKey,organizationId,serverId?}`. Without `organizationId` it answers 400 |
| Replace | `POST certificates.update` `{certificateId,name?,certificateData?,privateKey?}`. **It takes no `serverId`**, so a certificate cannot be moved: make a new one on the other server |
| Remove | `POST certificates.remove` `{certificateId}`, answers `true` |

- **Every answer but that of `remove` has the private key in it,** in clear. Fleet keeps the ID, the name and the server.
- Dokploy writes `chain.crt`, `privkey.key` and `certificate.yml` to `/etc/dokploy/traefik/dynamic/certificates/<its own name>/` on the server. Traefik served a new certificate about 2 seconds later, without a restart, also when the folder `certificates` was not there before.
- **The key file has mode 0644.** See `KNOWN_ISSUES.md` 610.
- **Nothing is checked.** A key of another certificate, or a text that is no certificate, is answered with 200. Traefik then shows its own default certificate.
- **Dokploy saves first and writes the files after that.** When the server cannot be reached, `create` answers 500 and the certificate is in the list, and `update` answers 500 with the new one in Dokploy and the old one on the server. So after an error look in the list by name and server, and never make a second one blindly.
  Only what the machine serves says that a delivery worked.
- A server that refuses the connection gives the 500 at once. One that says nothing gives it after 2 minutes and 15 seconds, so Fleet waits 3 minutes. Removing fails in the same way, and the certificate stays in the list.
- An ID that is gone answers 404.
- **Traefik prefers a certificate that it got by itself.** When `acme.json` has one for the name, `create` and `update` name it in `certificateConflicts`, and Traefik goes on serving its own. Dokploy has `settings.fixCertificateConflicts` `{serverId?,hosts}` for this, which takes it out of the file and **restarts Traefik**. Read in its source, not tried.

### What server setup does to the remote machine

It works as a **non-root user with passwordless sudo**, although Dokploy's documentation says root is required.
It works with Docker already installed and the journald log driver, and leaves `daemon.json` alone.

- Installs `unzip`, `git-lfs`, `jq` and similar with apt, and may upgrade `curl`
- Installs rclone, Nixpacks, Buildpacks (`pack`) and Railpack
- Starts a **separate one-node Swarm**. It does not join the panel's. It advertises the **public** address, unless
  a Swarm is already active, in which case it leaves it alone
- Creates `dokploy-network`, `/etc/dokploy` (owned by the SSH user), and `dokploy-traefik` on 80 and 443
- Starts `dokploy-agent`, a monitoring service
- Adds the user to the `docker` group, which is the same as root
- Leaves UFW rules alone. Docker adds its own rules, so only `DOCKER-USER` keeps 80 and 443 closed

A second run changes nothing it finds in place, except that it restarts `dokploy-agent`. Without preparation, several
parts are **not pinned**: `dokploy/agent:latest`, the newest rclone, and Railpack. The log says Railpack 0.15.4, but
0.46.2 was installed, because `sudo` drops the variable that holds the version. The `dokploy_remote` role installs the
tools and starts the Swarm first, and Dokploy's setup then leaves them alone. Only the agent stays unpinned.

### Connecting over the tailnet

No setup was needed on the panel machine. The container's traffic leaves through the host, and the remote sees
the panel machine's Tailscale address. 50 MB crossed at 40 MB/s, so the smaller packet size of the tailnet is not
a problem. **Tailnet names do not resolve inside the container**, so register servers by Tailscale IP.

Do not turn off `AllowStreamLocalForwarding` in the remote's `sshd`. The panel receives monitoring data through a
forwarded socket on the same SSH connection (read from the source, not tested by turning it off).

## VictoriaLogs

Tried on 2027-01-01 on Debian 13 and Ubuntu 24.04, with two servers and machines that send over the tailnet.

| What | Version |
|---|---|
| `victoria-logs`, in `victoria-logs-linux-<amd64 or arm64>-v1.57.0.tar.gz` of the releases of VictoriaLogs | SHA-256 of the archive: amd64 `f4f6b09eb65ce29570ab80db615c324192069be4eeed80f5db5077bd9ac4273c`, arm64 `896d1f0a13f9c40563e947548b113b842cc9d50e1280478cf85404ff7a02fb9b` |
| `vmauth`, the gateway, in `vmutils-linux-<amd64 or arm64>-v1.159.0.tar.gz` of the releases of VictoriaMetrics | SHA-256 of the archive: amd64 `e1a46285b8336b9f626a4e4291c8dc51d690f69e2dc7405bc6c14ec052c8715b`, arm64 `314c108d5858f5c8e1d5c3fa21cfb2fb77594374926ad0a9c646b921cdf26b16` |
| `vlagent`, in `vlutils-linux-<amd64 or arm64>-v1.57.0.tar.gz` of the releases of VictoriaLogs | SHA-256 of the archive: amd64 `67f7d3088925e38785639f1f630ab9b57050b22417b8955b8e14824a521d9af9`, arm64 `df73871f96e56d8279bd16043df1b35007616f55c4d7e1edf5a7bd03c03f727d` |

### The gateway and the store

- **`vmauth` answers about itself on its own port without a token,** unless `-httpInternalListenAddr` names another place for that. With a socket there, the port answers 401 for every path.
- `vmauth` cannot reach a store behind a socket, and does not use a name and password in `url_prefix`. A header `Authorization: Basic` works, and only inside each entry of `url_map`.
- `-httpAuth.password=file://...` of VictoriaLogs covers every path but `/health`.
- Both end at once when the address to listen on is missing.
- VictoriaLogs calls `mincore`, which `@system-service` of systemd does not list.
- It says that it has a line up to 5 seconds before the line is on its disk.

### Syslog of TrueNAS

Measured with TrueNAS 25.10.10 on 2027-01-01, over TCP and the tailnet.

- **The lines reach the log machine from the tailnet address of TrueNAS itself,** seen with `tcpdump` on `tailscale0` on Debian 13 and Ubuntu 24.04.
- **`remote_ip` is that address,** because no Docker passes the port on. Nothing in Fleet uses it, and nothing may decide by it.
- **After a restart TrueNAS dials the log servers before its Tailscale app runs,** through its normal network. Where that leads nowhere, the lines of the start waited and arrived 4 minutes after the power was back. Where a router leads to the tailnet, the connection is made and then hangs when Tailscale starts: nothing arrived for 16 minutes, and then what had waited came.
- The format is RFC 5424. `hostname` is the name in TrueNAS, and `app_name` the program, such as `systemd` or `kernel`.
- Lines of the audit log have `app_name` `TNAUDIT_MIDDLEWARE`, `TNAUDIT_SYSTEM` and so on, no message, and the fields `TNAUDIT.event`, `.event_data`, `.user`, `.addr`, `.success` and `.sess`.
- Logs of apps do not come.
- **TrueNAS keeps nothing for a log machine that is off:** of 90 seconds without power nothing came afterwards, and new lines did within 4 minutes.
- **A line without an end** filled the memory of VictoriaLogs 1.57.0 (1 GB) after 254 MB, and the kernel killed it. `vlagent` with 128 MiB stopped after 8 to 48 MB, six times, and was back each time within seconds, while the lines of TrueNAS went on arriving.
- A line of 1 MB or 20 MB does not arrive in either, and the lines after it do.

### Reading

`POST /select/logsql/query` with `query`, `start`, `end`, `limit` and `timeout`, and the read token as `Authorization: Bearer`. The answer has one object of JSON in each line, and every value is a text, also numbers.

- **A text in a question goes through `quoteForLogsQl`.** The form of JSON is what LogsQL reads too: a line with `" or * | x \ end` was found by its exact text, and `a" or *` found nothing.
- A question that cannot be read answers 400 and repeats the question. So Fleet never shows that text.
- `collapse_nums at _msg prettify` makes `run=a n=<N>` from `run=a n=17`. It knows UUIDs, IPv4 addresses, dates and times. It does not know IPv6 and MAC addresses, e-mail addresses, IDs of letters and digits, or `10MB`, so Fleet has patterns of its own for these. Names stay as they are.
- `decolorize` takes no `if`. A question with one is refused.
- `row_max` gives a text of JSON with the wanted field in it. Counts are texts too.
- An empty line is saved as `missing _msg field; see https://docs.victoriametrics.com/victorialogs/keyconcepts/#message-field`. So is a line of 10 MB in the journal: its text is lost, and its priority stays.
- VictoriaLogs adds a field `level` from the priority. Fleet does not use it, because for a container it says nothing.
- Lines of a container have `CONTAINER_ID`, `CONTAINER_NAME`, and for a cut line `CONTAINER_PARTIAL_ORDINAL` from 1.
- **Time,** on 4 processors: counting 3,000,000 lines took 3.4 seconds, and grouping 3.9. 100,000 different errors took 0.2 and 2.3.

### Sending

`systemd-journal-upload` sends the journal to `vlagent` at `http://127.0.0.1:9429/insert/journald`, in a network that only the two have,, and adds `/upload` itself. `vlagent` sends it to each server at `/insert/native`.

- **Two servers do not wait for each other.** While one was away, the other got everything, and the first got the rest after its start.
- **What a server answers decides:** after 401, 403, 413, 429, 502 and 503 `vlagent` tries again, and nothing was lost. **After 400 and 404 it throws the block away.** A missing route of `vmauth` answers 400.
- **The order of the servers must not change while something waits.** The folder of what waits has the position and a hash of the address in its name. After the order was changed, what waited was lost, also when the order was put back.
- **A `vlagent` that is killed loses what was in its memory:** 628 of 30,000 lines without a remedy. Blocks that are being sent are in no file and in no number of what waits, and while a server is away they stay there. See "fleet-logs" in `docs/bootstrap.md`.
- `systemd-journal-upload` got stuck on none of 13 strange entries, such as fields with binary data, empty ones, a name of 64 letters and lines of 10 MB. A line above 256 KB arrives without its text.
- While `vlagent` was away for 65 minutes, the upload waited in the journal and then sent everything. A line can arrive twice, with the same `_time` and fields. `count_uniq_hash(_time, CONTAINER_ID, SYSLOG_IDENTIFIER, _msg)` counts it once, and took 5.2 instead of 4.6 seconds over 3 million lines.
- The package `systemd-journal-remote` also has a receiver. It was off on both systems, and nothing listened on 19532.
- `vmauth` answers `/metrics` to both tokens, with its own numbers. Those of VictoriaLogs are at `/store/metrics` for the token that reads: `vl_data_size_bytes`, `vl_max_disk_space_usage_bytes`, `vl_free_disk_space_bytes`, `vl_partitions` (one for each day) and `vl_storage_is_read_only`.
- `/insert/native` needs `?version=v1`. Without a body it answers 200 and saves nothing, which shows whether a token is accepted.
