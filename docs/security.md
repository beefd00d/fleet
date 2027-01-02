# Fleet: Security

| | |
|---|---|
| Version | 0.84.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2027-01-02 10:06 CST |

What was proven on real machines, what the design must do because of it, and how the app does it.

## Sign-in through Tailscale identity headers

Fleet trusts `Tailscale-User-Login`, which Tailscale Serve adds to each request. Tested with Tailscale 1.106.6,
using a server on `127.0.0.1` that repeats the headers it receives.

| Request | Machine's own name | Service (`svc:fleet`) |
|---|---|---|
| From the owner's computer | Owner's login, name and picture | Same |
| Same, with forged `Tailscale-User-*` headers | Forged values gone, owner's real login | Same |
| From a machine with a tag | No identity headers | Same |
| From a tagged machine, with forged headers | No identity headers | Same |

Forged copies were sent twice, in lower case, and with underscores (`Tailscale_User_Login`). All were removed.
`X-Forwarded-For` is overwritten too.

**HTTPS is tested for the machine's own tailnet name** (ports 8443 and 8444, with a real certificate): forged headers
are replaced when sent once, twice, in lower case, with underscores and over HTTP/1.1. For a Tailscale Service the
test ran over HTTP only. In Tailscale's source both use the same code to add these headers.

### What can still forge the headers

Serve protects only requests that go through it. Tested with the real app on a Fleet host behind Tailscale Serve,
each time with the owner's own login in the header:

| From | Result |
|---|---|
| The owner's device through Serve, with somebody else's login forged once or twice | 200 as the owner. Serve replaces it |
| The Fleet host itself through Serve. It has a tag | 401 |
| A tagged server through Serve | No connection, because the Tailscale policy does not let it |
| A container on another network, also `dokploy-network`: to the app's address or name, every gateway, the public and tailnet addresses, Serve, or with `NET_ADMIN` and a route of its own | No connection |
| A container on `fleet-private`, or inside the network of the container `web` | 401 |
| The internet, on the public IPv4 and IPv6 addresses | No connection |
| Any local user of the machine, to `127.0.0.1:8700` or the container's address | **200. Forged login accepted** |
| A container with `--network host` | **200. Forged login accepted** |

### What the design must do

- Bind to `127.0.0.1`, and give Fleet's containers a Docker network that nothing else joins. Never attach them to
  `dokploy-network`, which every Dokploy app can join.
- Treat host networking and access to the Docker socket on the Fleet host as full access to Fleet. An app
  deployed there through Dokploy must have neither.
- Refuse a request with no `Tailscale-User-Login`. That is what a tagged machine looks like.
- Check the login against the list of allowed logins. Being on the tailnet is not enough.
- **Tag the Fleet host early.** A request from the machine to its own address carries that machine's identity.
  With a tag that is nobody. Without one, it should be the owner, so any process there could sign in as the owner.
  The tagged case was tested. The untagged case follows from how Tailscale assigns identity, but was not tested.

### How the app does it

`src/middleware/signIn.ts` runs before every page, server function, route and stream. The rules are in
`src/server/signIn/identifyRequest.ts`. In this order, a request is refused when:

1. **The connection does not come from a trusted address** (`FLEET_TRUSTED_PROXIES`): 401. This is the address of the
   socket. `X-Forwarded-For` is never read, because anyone can send it.
2. **There is no login**: 401. That is a machine with a tag.
3. **The login is not in `FLEET_OWNER_LOGINS`**: 403. A header sent twice becomes one value with a comma and matches
   nothing. `tagged-devices` cannot be put on the list.

In a container, Tailscale Serve seems to connect from the Docker network's gateway, because of the published port. The web
image therefore sets `FLEET_TRUSTED_PROXIES=gateway`, and Fleet looks the address up in the routing table. **This closes the
hole of a container on the same network**, which connects from its own address. Tested with the image: a forged login got
401 from a container on the same network and from inside Fleet's own container, and no connection from another network.

**It does not stop a program on the machine itself**, or a container with `--network host`. Both also seem to come from the
gateway. The list above still applies to them.

- **Without a sign-in** Fleet answers `GET` and `HEAD` of `/healthz`, which says only whether it works (and, like every page, the random id of the build, which tells nothing about the version), the files in
  `dist/client`, which are the same for every installation, and `//path`, which redirects to `/path`. A test goes
  through every route and server function and fails when another one answers.
- **Requests from other sites are refused** for every change and every server function, from `Sec-Fetch-Site` or `Origin`.
  Tailscale signs in whatever the owner's browser sends, so without this any web page could press Fleet's buttons.
  Pages also cannot be shown in a frame.
- **`FLEET_DEVELOPMENT_LOGIN` signs in everyone who reaches the port.** Fleet does not start with it unless `NODE_ENV` is
  `development` or `test`. A missing `NODE_ENV` counts as production.
- **A failed server function sends the browser only a general message.** The reason is in the log.
- The log has the reason, address and path of a refused request, never the login.
- The database and its copies can be read only by the user that Fleet runs as.

## The update button

Fleet will have root on every machine, so a bad update would reach all of them. The rule: **someone who took over the app
can at most install a real, newer release, or go back to the one from before.**

- The app has no Docker socket, no key for its own machine and no root there. It can write two files for the machine, in a
  folder that holds nothing else: this one, and the one that asks for a backup of Pulse ("The backups of Pulse").
- **The updater reads at most 33 bytes of it and accepts only `X.Y.Z`.** It removes the file before it does anything. It
  does not follow a link, wait for a pipe or repeat in its log what it found. The app owns that folder, so everything in it
  is treated as hostile.
- **What a release says is signed.** `fleet-release.json` has the version, both images by digest and the whole
  `compose.yaml`. The certificate must name this repository, `release.yml` and the tag of exactly this version, so a real
  signature of one release does not fit another, and a signature from another workflow or branch fits none.
- Each image is signed too, and is pulled by its digest. A tag is never used.
- **Never older.** Otherwise a release with a known hole could be put back. Going back is limited to the one version from
  before, for 7 days, and its files are on the machine already. Only root can ask for another older version, with
  `--allow-downgrade`, and its signature is checked in the same way.
- **Backups are made and restored inside a container,** as the app's own user. The app owns that folder too, and root
  would follow a link that it put there.
- `status` and what `fleet-audit` found are read-only in the containers. Both containers can read them.
- The updater itself is changed only by `install.sh`, from a workstation.

What this does not cover: someone who can push a version tag to the repository can publish a release. Protect `master` and
the tags `v*`. The signing certificate and the log it is in are public, which shows the repository's name.

With `--build` there is no signature. Root made the images on the same machine.

## Keys of outside services

The keys of Porkbun, the client of Tailscale and the addresses for notifications are entered in the app and saved in `integrations/porkbun`,
`integrations/tailscale` and `integrations/notifications` in the data folder. The API key of iplocate.io goes to `integrations/iplocate`, and the account ID and license key of MaxMind to `integrations/maxmind`. An access to Pulse that is entered goes to `integrations/pulse`, the two keys of Dokploy go to `integrations/dokploy-read` and `integrations/dokploy-setup`, and the address of the heartbeat to `integrations/heartbeat`. The one from the installer is a file that Fleet can only read.

- **Locked with `FLEET_SECRET_KEY`** (AES-256-GCM), which is outside that folder. So neither the folder nor a copy of it is enough.
  Backups of Fleet hold only the database, which never has the keys.
- Someone who took over the app has both and can read them. Limit the key at Porkbun to DNS, to the domains of
  Fleet and to the address of the machine. The page shows that address.
- **The keys go to the server once and never come back.** The page knows only: not set, set, or cannot be opened. The addresses for notifications are the exception, see below.
  Of the Tailscale client it also gets the ID, which is no secret. The database has an HMAC of the ID, made with the secret, to know which client was tested.
- **Fleet needs no key of a TrueNAS system.** Pulse has it, and Fleet reads Pulse. Only when the owner enters one as an extra, which goes beyond the spec, it is in `integrations/truenas-<id of the machine>`, with the fingerprint of the certificate that you trusted. No authority is asked about the certificate, and the key goes only to that one. So the first comparison counts, and a renewed certificate must be compared again.
- A key with the role "Readonly Admin" can change nothing in TrueNAS, but it can make more keys for its own user. After a break-in, delete all keys of that user, not only this one.
- **The temporary key of a TrueNAS setup is no saved access.** See "The temporary key of TrueNAS".
- They are never logged. An error names the problem and not the request. The form accepts only letters, digits and `_` after the start,
  because Node repeats a header with a wrong character in its error message.
- **The key for setups of Dokploy is as strong as root on every server of Dokploy.** It is used only in jobs that the owner starts, is never an argument or variable of a playbook, and is hidden in the output of its job. Scheduled tasks and the check before a move use the read-only key. `tests/unit/setUpMachine.test.ts` looks for it in the jobs, events, logs and inventories.
- **Whoever controls Dokploy controls the machines in it.** The SSH key `Fleet` in Dokploy logs in as the admin user, who has sudo without a password. It works only over the tailnet once public SSH is closed.
- **Secrets of Dokploy never leave its client.** An answer can have environment variables, passwords and private keys of apps in it. `src/server/integrations/dokploy.ts` gives on only the fields that it names, and its errors have no cause
  and no text of Dokploy. `tests/unit/dokploy.test.ts` puts a marked secret into every answer, whole, broken, refused and cut off, and looks for it in what is returned, logged, thrown and saved.
- **A crash writes no memory to a disk:** the containers of Fleet have a limit of 1 byte for core dumps. With 0, Linux still gives a dump to a program that takes them, as on Ubuntu. With 1 it makes none.
- The clients follow no redirect, which would take the keys to another address.
- **The address of a webhook and the topic of ntfy are kept out of everything but one form.** Whoever has one can send to it, and with the topic also read. So they stay in the locked file, and no error, log, event, message, output of a job or other page has any part of them, not even the name of the server. Where a redirect leads is not repeated either.
  **Settings > Notifications shows them to the signed-in owner,** who entered them and has to be able to check and correct them. That is the answer of `fetchNotifications`, and the only one with an address in it. Whoever can open Fleet as the owner could already send messages to another address, and can now read these too.
  `tests/unit/sendNotifications.test.ts` looks for the addresses in the data folder, the log and all answers after refusals, redirects and failed connections, and fails when another file of the code reads them. `tests/end-to-end/notifications.spec.ts` looks for them on other pages.
- **The address of the heartbeat is a secret too:** whoever has it can keep the outside service quiet while Fleet is down.
- An address may start with `http://`, for a receiver inside the tailnet. Over the internet everybody on the way could read it and the messages. Discord takes only `https://`.
- **Messages leave Fleet.** They name machines and what is wrong with them, and ntfy.sh and Discord can read that. Never put a secret into one.

## The temporary key of TrueNAS

The setup of a TrueNAS system is the only time that Fleet changes one, and the only job for it that changes something (`trueNasSetupJob`). It needs a key of a full administrator. **Such a key can do everything:** delete pools, read all files, make users and run commands. Its limits are those that Fleet keeps itself:

- **The owner confirms the certificate first.** It is read without the key. The key goes only to a system with that certificate, in every connection.
- **Nothing changes before the owner approved the list.** The server compares each change with the approved text again right before it. Anything that is not on the list stops the job.
- **Fleet holds the key twice, each time for one job:** for the look, and again after the approval. In between only the open page has it. It is locked in a file for each run of a job, as the password of a first login is (`queued-logins`), and never in the database, the parameters of the job, its log or an event.
- **The file is erased when the job ends, fails or is cancelled, also in the queue, and before Fleet saves how it ended, so that a full disk does not keep it.** Only while a full disk stops a step in the middle, the key waits with it. So Fleet holds the key as long as the job waits and runs. An installation of the app is given up after 15 minutes, and then once more 15 for joining. A file that no job needs is erased by the worker within seconds while it runs, and as soon as it has opened the database when it starts, also with a full disk (`eraseLeftLogins`). A disk that was full before everything stopped can keep the database from opening, and the file waits too. That covers a worker that was killed, `web` that was killed while it saved or cancelled a job, and an erasure that failed. **Until the erasure works the page says that Fleet still has its copy,** and the worker goes on with other jobs: standing still would not remove the file.
- **Fleet deletes its older key `fleet-pulse` only after the owner said which connection of Pulse is this system,** unless no connection is in doubt. Others that can need the key are named in the change that the owner approves, because they stop working if they do.
- **The last step deletes the key on TrueNAS and proves it with a new login that must be refused as `AUTH_ERR`.** Another refusal, such as a second factor, proves nothing. TrueNAS lets a connection that is open go on after its key was deleted, so a call over that connection would prove nothing.
- **When the job does not get that far, Fleet does not try to delete the key,** because it could not prove it. The page says whether the key still exists, or that Fleet does not know, and how to delete it.
- **The key that Pulse gets is never saved, shown or logged by Fleet.** It goes from the memory of the worker to Pulse. When Pulse cannot use it, Fleet deletes it again, and waits 15 seconds for a key that TrueNAS is still making. A worker that was killed or stopped right between, or a TrueNAS that is gone, can leave a key in TrueNAS that nobody has a copy of; the next setup replaces it.
- **Every answer of TrueNAS is cleaned of all keys that the job knows, before anything is cut, saved or logged** (`createClient`), because TrueNAS could repeat them in a name or an error.
- **The log servers that the owner entered in TrueNAS are never changed or removed.** They get the audit logs too once Fleet turns these on, and the list says so before. TrueNAS takes only a whole list, so an entry that somebody saves there in the same moment, between Fleet's reading and writing, is lost.
- **While a job waits or runs, the role and location of the machine cannot change and its addresses cannot be removed,** because Fleet could then not take its keys back.
- **The Tailscale key for the app works once and for 15 minutes.** TrueNAS keeps it readable in the settings of the app, where it is of no use after that.

## SFTP storage

It often has the only backups, so somebody who gets into Fleet must find as little there as possible, and Fleet itself must not be able to break them.

- **Fleet cannot write there.** Its client has five kinds of request: begin, open a folder, read it, close it, and ask for the space. Nothing in the code can send another. A test asks for that list, and not for what is missing from it.
- **That protects from faults of Fleet, not from a thief.** Who has the password or key can do everything that the login may. So the page and the guide ask for a login that can only read.
- **The password** is in a sealed file, together with its host, port and user, and goes to no other. `sshpass` gets it on a descriptor, so it is in no list of processes, job, event or log.
- **Another fingerprint gets nothing.** `ssh` runs with `StrictHostKeyChecking=yes` and only the key that the owner confirmed.
- **One try.** After a refused login or another fingerprint nothing logs in by itself until a **Test again** has worked. A login without a clear yes counts as refused. Fleet offers only the one key that was chosen.
- **The server is not trusted.** What it says in its greeting decides nothing: only a file that `ssh` makes after the login proves that it worked, and everything without that proof counts as refused once the password or key was offered. Each length in an answer is checked, a name with a slash ends the session, links are not followed, and there are limits for time, files and bytes. No text of the server is stored or shown, except names of folders without control characters.

## Who can change DNS

- **Only `worker` changes or reads records for the page Domains.** `web` queues a job. It opens the keys only for their test, the preview of names, and to know whether they are there.
- **A domain that is not managed is never touched.** `applyChanges` looks at `domain.managed` at the start and again before each change, so a job in the queue stops too when Managed is turned off.
- **A record that Fleet did not make is never changed** before the owner chose **Manage in Fleet**. NS and SOA records can never be taken over.
- **Nothing is overwritten that the owner has not seen.** Right before each change the record is compared with what the page showed.
- **MX records and TXT records for email need a second confirmation**, which the server asks for too (`isEmailConfirmed`), also for deleting and undoing.
- **The check of a service sends only the name**, to an address of a machine in Fleet, or to where the name points now when that is a public or a Tailscale address. It follows no redirect,
  and reads only the status. It accepts a wrong certificate, because it reports that, and nothing secret is sent.
- **A name for Tailscale only is no protection.** Fleet does not yet block a request for it on the public address of the machine, and the form says so.
- The key at Porkbun is the limit that holds even when Fleet has a fault or was taken over: give it only the domains that Fleet should manage.

**What others learn from a change.** After a name was pointed at a machine, the worker asks Cloudflare, Google and Quad9 for that name, without encryption. They learn the name and the public address
of the Fleet host. The name is public in DNS anyway. The test of the site asks only the new address and the one before, and only when they are public or on the tailnet.

**What the location lookup tells others.** Nothing, until you enter the key of iplocate.io.

| Who | Gets | When |
|---|---|---|
| iplocate.io, only with its key | The key, and one public IPv4 or IPv6 address in each request. No name, role or anything else of the machine. From the address of Fleet's own machine, which it sees as the sender | When you enter an address in a form, once after it was added, and once a day for each. Never because a page was opened |
| iplocate.io, when you test the key | `8.8.8.8`, a public DNS server | **Test and save**, and **Test the saved key** |
| MaxMind, only with its keys | The account ID and license key, and which database Fleet wants. **No address of a machine** | Once a day while GeoLite2 is chosen, and when you test the keys |
| The storage of MaxMind at Cloudflare | That somebody at this address downloads GeoLite2. Not the keys | When there is a new version |
| DB-IP | That somebody at this address downloads its database | Once a month while it is in use |

- **Never sent:** addresses in private networks, on the tailnet, link-local ones, those for documentation, and every address of a machine at home, also its public one. `askAndSave` in `src/server/locations/addressLookups.ts` is the only place that sends an address of a machine, and it asks `isOnInternet` first. `tests/unit/iplocate.test.ts` has the list.
- An address that you typed for a machine at home is not looked up. When you correct a machine to be at home later, its address was sent before.
- iplocate.io can conclude from this which servers belong together. Who does not want that leaves the key out.
- What comes back is not trusted: texts are cut and lose their invisible characters, and a provider is only a suggestion that you confirm. Databases are read as data, with limits for their size, and no path in an archive is used.

## Who can reach what

| From | Can reach | Why |
|---|---|---|
| Tailnet (`tailscale0`) | Every port, including container ports. The rule is `ufw allow in on tailscale0` | The Tailscale policy decides who gets this far |
| Internet, before lockdown | 22 and `fleet_ssh_port` | A mistake during setup must not cut off the first connection |
| Internet, after lockdown | Nothing for SSH | Two ways in are left, both only on the tailnet, except at home: Tailscale SSH on 22, and the normal server on `fleet_ssh_port`, unless `fleet_sshd_mode` is off |
| Internet, roles `app` and `prx`, but never with `fleet_hosting: home` | 80/tcp, 443/tcp and 443/udp (HTTP/3) | Only these machines serve public sites. A service at home is published through a `prx` machine |
| Home network, with `fleet_hosting: home` and `fleet_home_network` | 22 and `fleet_ssh_port`, after lockdown too | A way back in without the tailnet. Fleet accepts only a network inside a private IPv4 range, and closes public SSH at home only when it knows that network and the owner has confirmed it |
| Fleet's `worker`, through the home gateway | Port of the login on machines at home that have no Tailscale; a ping and ports 80 and 443 of network devices there; the port of TrueNAS that you entered | See "The home gateway" |
| Fleet's `worker` | The host and port of each SFTP storage that the owner entered, on the internet | See "SFTP storage" |
| Containers | The internet and each other as Docker allows | |
| Fleet's `web` and `worker` | iplocate.io and updates.maxmind.com, when their keys are set | See "What the location lookup tells others" |
| Fleet's `worker` | Other machines: the port of the first login, and `fleet_ssh_port`, over the public address until the machine is on the tailnet. The Tailscale API | It sets them up. It is the only container that also reaches port 22 on the tailnet, and 9427 of the log servers: see "Containers must not use the machine's Tailscale SSH rights" |

Rules match the **interface** a packet arrives on, never a private or `100.x` source address. Some providers put a
second, private IPv4 address on the public interface, and other customers may share that network.

## What a monitor may ask

A monitor makes Fleet and other machines send requests to an address that somebody typed, so it could be used to look into places that only they can reach.

- **The target is data.** `src/shared/uptime.ts` accepts only the signs of a name, an address or a URL. It goes to another machine through the input of a fixed script, never into a command.
- **Refused:** loopback, link-local with the metadata services of providers, networks of Docker on that machine, private networks, and multicast, also when they are written as IPv4 inside IPv6. An address of the tailnet needs a monitor that says so.
- **The address is checked, not the name,** and the request goes to the address that was checked, so DNS cannot change in between. Every redirect goes through the same.
- **Each place asks its own routes too:** an address that leads to the machine itself is left out, whatever it looks like. A container network is refused by its private range.
- **A place looks up a random name under `.com`** when the name servers of a target give no answer, to know whether its own DNS works. It says nothing about Fleet or the target.
- **A place that was taken over can lie about a website,** which counts as one place among the others. It cannot hold up the worker with a long line, or cause a message about a fault of Fleet.
- **A place that refuses the login is not asked again** until the owner has tested the login, so Fleet does not fill its log or get banned there.
- Fleet reads the status code, the time, and where a redirect leads. It saves and shows nothing of the page.
- Places are other machines that Fleet logs in to anyway. They get no key, no package and no new right.

## Pulse

- **It answers only on the machine itself and on the tailnet.** Docker publishes it on `127.0.0.1`, Tailscale Serve on the tailnet. It has no name in Traefik. `install.sh` looks at 7655 and 8445 from outside at the end of each run.
- **It has its own sign-in.** The admin is made in the same run that starts it, with a random password.
- **Three kinds of tokens.** One reads, one adds machines, and each agent has one that can only report. The token that may do everything is deleted. Somebody who took over a machine can send wrong values for it, and read nothing.
- The token for adding machines can change the settings of Pulse. Only the worker uses it.
- **An agent in the group of Docker could do as much as root on its machine.** It takes no commands from Pulse, does not update itself, and runs with a checked program. Without the group it sees no containers.
- What a machine reports is text of a stranger: it is cut, control characters are taken out, and React escapes it.

### The backups of Pulse

They are in `/var/lib/fleet/pulse-backups`, which only root can open. **They are not encrypted, and hold what is needed to open the secrets of Pulse:** the
key and the locked files are in one archive, because one is worth nothing without the other.

**A thief of that folder, or of a copy of it, gets:**

- the password of Pulse's admin and the tokens of Fleet and of the Fleet host's agent. Pulse answers only on the tailnet, so the thief also needs a way into that;
- every key and password that Pulse was given: for Proxmox nodes, TrueNAS, mail and webhooks. With Fleet's setup those of Proxmox and TrueNAS can only read;
- the names, addresses, disks, containers and history of all machines.

**The thief does not get** a key of Fleet, its database, a login to a machine, or a way to run something on one: agents take no commands. After a theft, change
the password and the tokens in Pulse and the keys that it holds. A copy elsewhere needs a place that encrypts, such as restic.

- **The app cannot read, delete or restore them, and has no access to Pulse's data.** It writes one word, `scheduled` or `manual`, into `request/pulse-backup`. `fleet-pulse-backup` reads at most 32 bytes, as the updater does, and
  removes everything else. Somebody who took over the app can so stop Pulse for a moment at most 8 times a day, also when the backups fail, and fill the disk only down to 3 GB.
- The app sees names, times, sizes and the last result in `status/pulse-backups.json`, and no secret.
- **The container of Pulse could put a link into its folder,** and root would copy what it points at. So links and everything else that is no plain file or folder are left out, and each file is opened without following one. **The databases are not opened by root:** a file beside a database can tell SQLite to delete any other file by its path. The user `nobody` checks each in `/var/lib/fleet-pulse-check`, a folder that is there only during the check, with nothing else in it.
- **A backup is compared with the checksums inside it.** That finds damage, not a forger: whoever can write to the folder can also write the list. Restore only files that you made. What a forged one could do is limited: it makes plain files below Pulse's own folder and nothing else.

### What the Tailscale policy needs

Fleet never changes the policy. Without a rule, `tag:server` does not reach `tag:fleet`, so no agent can report, and the role stops with a message.

The aim of the spec is a name that stays when Pulse moves to another machine:

1. Give the Fleet host the tag `tag:fleet`.
2. In Tailscale under **Services**, define `pulse` with the port `tcp:443`.
3. Add this to the policy:

```json
"grants": [
  // The agents on all machines report to Pulse, and reach nothing else.
  {"src": ["tag:server"], "dst": ["svc:pulse"], "ip": ["tcp:443"]},
  // The owner opens Pulse. The Fleet host reports to it too.
  {"src": ["autogroup:owner", "tag:fleet"], "dst": ["svc:pulse"], "ip": ["tcp:443"]},
],
"autoApprovers": {
  "services": {"svc:pulse": ["tag:fleet"]},
},
```

4. Run `install.sh` again. It says which address the agents get. Machines that had the agent before need **Install the Pulse agent again**.

Until then agents report to the machine's own name, which needs this rule instead:

```json
{"src": ["tag:server"], "dst": ["tag:fleet"], "ip": ["tcp:8445"]},
```

**Neither text was tried,** because the tests may not change the policy. They ran with a Fleet host that had `tag:server`.

### The log servers

Machines send logs to port 9427 of a log machine, and Fleet reads them there. TrueNAS can send only syslog, to port 5514. Both ports are on the address of the tailnet only.

```json
{"src": ["tag:server", "tag:fleet"], "dst": ["tag:server"], "ip": ["tcp:9427"]},
{"src": ["tag:server"], "dst": ["tag:server"], "ip": ["tcp:5514"]},
```

**This text was not tried.** The policy of the test machines lets `tag:server` and `tag:fleet` reach every port of `tag:server`, so both ports answered without it (2027-01-01).

- **Without a token nothing answers on 9427,** also not what the gateway says about itself: `/metrics`, `/flags`, `/debug/pprof/` and the rest answer 401. Those are only on a socket for root. No token was in its heap profile. Fleet lists a log server only after it tried these paths.
- On 9427 stands the gateway `vmauth`, and not VictoriaLogs. One token may only write, and every machine has it. One may only read, and only Fleet has it, in `integrations/log-servers`.
  Tried: each token got a refusal for what the other may do, for deleting and for the page of VictoriaLogs.
- On 5514 everybody on the tailnet who may reach it can write lines, because syslog has no login. That is TrueNAS, and every program of a machine that is not in a container.
- **Containers reach neither port,** on the log machine or through the Tailscale of another one. Only Fleet's worker reaches 9427. See "Containers must not use the machine's Tailscale SSH rights".
- **What reads 5514 can be stopped** with a line that never ends. It is a program of its own, so this stops neither VictoriaLogs nor the logs of the machines: see `KNOWN_ISSUES.md` 540.
- **Nothing may decide by the sender's address** in a line of syslog. A program can write any name into a line.
- **The audit log of TrueNAS says who logged in, from which address, and what was changed.** It is on both log servers then, for whoever has the token for reading. TrueNAS hides secrets in it. Over the tailnet it is encrypted, but after a restart TrueNAS dials before its Tailscale app runs: see `KNOWN_ISSUES.md` 541.
- **Every machine has the same token for sending.** Whoever takes over one machine can write lines in the name of every other, and fill the disks of the log servers up to their limit, which deletes the oldest days. It cannot read or delete a line. **The same goes for everybody who reaches port 5514, TrueNAS too:** in a test 7 GB in 7 minutes deleted four of five old days of all machines on that server. The limit of the disk does not hold within the two newest days, so the disk fills until 5% is free and the server takes no more logs. **Nothing limits one sender, and Fleet does not warn about one.** See `KNOWN_ISSUES.md` 542.
- **A sender cannot make a log server refuse the lines of today** by writing lines from the future. Until 2027-01-01 it could, with the token that every machine has: see "Role: log_server" in `docs/bootstrap.md`. It can still have yesterday deleted early, with lines dated tomorrow and a full limit, and hide until the end of tomorrow (UTC), so for almost two days, that the machine whose name it uses fell silent. That machine then has a warning.
- On each machine only root and the user `vlagent` reach `vlagent`, over a socket. Every other program can write to the journal, and journald adds the service and the user itself, so a line cannot name another one there. The text and `SYSLOG_IDENTIFIER` are the program's own. Root of a machine, and whoever reads its token, can still send any line.
- On a log machine VictoriaLogs listens on `127.0.0.1:9428` and wants a password from every local program. Only `/health` and `/-/healthy` answer without it. systemd holds that port and 9427 also while the log server is stopped, so no other program can take them and collect tokens. The one exception is the moment in which the role restarts those sockets, after a new tailnet address or a changed unit. Port 5514 is free for the seconds or minutes in which its reader is stopped: a local user who takes it then gets the syslog of TrueNAS, with no token in it, until they let go.
- The tokens are in `/etc/fleet/log-server/auth.yml` on a log machine and in `/etc/vlagent/token` on every machine, both closed to normal users. Fleet puts them on a machine in `/run/fleet`, in memory and for root, and removes that file when the role has ended. A worker that is killed in between leaves it there until the next run or restart. `install.sh --logs` writes the one for sending to `/etc/fleet/log-write-token` on the Fleet host.
- Before Tailscale has its address nobody can reach port 9427, which waits on that address alone, and nothing listens on 5514.
- **Logs can hold secrets** that a program wrote into them. Whoever has the token for reading sees all logs of all machines.

**What Fleet does with lines of logs:**

- **They can hold passwords.** Fleet reads them only when the owner asks, keeps at most 50 samples of 500 characters for each machine, and deletes them after an hour, whatever the schedules say. The tab Errors says so. A backup of the database that is made in that hour has them too.
- No text of a line is in an event, a message, the output of a job or the log of Fleet.
- **They are the text of strangers.** Patterns over them run in VictoriaLogs only. Texts go into a question only as a quoted text. Signs that turn or hide a text are taken out, and the page shows the rest as plain text.
- **A machine is believed about itself only as far as its token goes.** Every machine has the same token for writing, so one that somebody has broken into can write lines in the name of another.

## Proxmox nodes

| From | Can reach | Why |
|---|---|---|
| Tailnet | Every port, also the panel on 8006 | As everywhere |
| Internet, and neighbours at the provider | Ping, and what a rule of the owner allows. No rule under Datacenter > Firewall opens SSH, the panel, SPICE, the consoles, moving guests or rpcbind. One on top of the node's own list can, until the role runs again | A service that is started later must not be public by itself. Proxmox would let the neighbours in |
| Home network, with `fleet_hosting: home` and `fleet_home_network` | 22 and `fleet_ssh_port`. The network of the node also the panel, through Proxmox's own rules | A way back in without the tailnet |
| Guests on an internal bridge, which nobody else is on | Every port of the node. Not SSH and the panel on a bridge with public addresses | It can be their DNS, DHCP or proxy. `proxmox_firewall_internal_interfaces` narrows it |
| Guests on the public bridge | As the internet | Nothing on the bridge tells them apart |
| Other networks of the node, such as a private one at the provider | Nothing, unless the name of the node leads to an address there: then the panel and SSH, through Proxmox's own rules | Other customers can be in it |
| Through the node, to and from guests | As before | Fleet changes no guest, NAT or forwarding |

- **Root can log in with a key,** on 22 and 5822, unlike on other machines. Nodes of a cluster need it. From the internet neither port answers.
- **The panel still takes the password of root,** over the tailnet only. Turn on two-factor sign-in there.
- **Fleet logs in to every node each 5 minutes,** as the admin user with sudo, to read its guests. This is in the log of SSH on the node. Nothing is changed there.
- **What a guest says about itself is not trusted.** Only its agent is asked, for its addresses. A wrong answer costs only the addresses of that guest.
- **Without Tailscale nothing is closed,** and passwords stay on: they may be the only way in.
- **Nodes of a cluster share the keys of root.** Setting up one of them lets you and Fleet into all of them with a key.
- **The token for monitoring can only read,** and is locked like Porkbun's keys. It never reaches a page, the database or a log.

## Lockdown

- **Only a login from outside can confirm it.** The machine cannot tell whether someone can reach it. A local check that
  Tailscale is connected does not cover a wrong Tailscale policy, a missing key or a workstation that left the tailnet.
- **The undo is armed before the first change** and survives a restart. It needs no network and no free disk space, is tried until it has succeeded, and opens SSH
  before it does anything else. Neither a reload of systemd, nor a restart, nor the clock can put it off, and neither can a program that hangs or keeps a lock: "The undo tool" in `docs/bootstrap.md`.
- **A role confirms only its own change.** Otherwise the proof of one role would keep what another one has left half done and never proven.
- **A damaged saved state opens SSH** and changes nothing else. So does one with SSH settings that the server does not start with. The keys and the other settings of sshd still protect it, and the alternative is a machine without a way in.
- **It stops for rules that are not Fleet's.** Fleet never removes them, so SSH would stay public after a lockdown that
  says it worked. This includes a rule for a single source address.
- **It stops when the Tailscale key expires within 90 days.** After lockdown an expired key cuts off both ways in. A
  machine with a tag has no expiry. For others, turn it off in the Tailscale admin console.
- **The machine also tests itself, over IPv4 and IPv6,** before it waits for the login. The workstation often has no IPv6,
  and a rule written into `before6.rules` by hand is not in UFW's own list. This test does not come in through the public interface, so
  the machine also reads its rules, those that are loaded and those that UFW loads at the next start: one that lets SSH in from outside the tailnet makes the lockdown fail. So does
  another SSH server that starts with the machine, also when it does not run now.
- **"Closed" needs two witnesses.** The machine has to report that SSH listens only on the expected ports and that no rule lets it in, and every one of those ports has to be silent from outside, at each
  public address that the machine says it has. When Fleet cannot reach IPv6, the page says that nobody looked at it from outside. A failed check never leaves "closed" on the page.
- **The worker has no IPv6 route,** and does not get one: the exception in the firewall for its container is IPv4 only on purpose, Docker would need IPv6 with address translation, and the Fleet host
  itself may have no IPv6.
- **Fleet proves it the same way as the installer.** Its worker logs in to `fleet_ssh_port` over the tailnet, twice before the
  change and once after it, and also asks the public ports. The confirmation is a command that only follows after all of that,
  so a worker that dies confirms nothing.
- **Fleet does not close its own machine.** A job would be cut off by the restart, and a login from the machine to itself
  proves nothing about others. The owner's workstation does it.
- Anyone with root can remove the mark that keeps it closed (`fleet_lockdown.fact`, see "Closing public SSH" in `docs/architecture.md`). That is not a new risk, because root can also change UFW.
- **A check is true for the moment in which it was made.** Root on the machine can open SSH again a minute later, in ways that no check reads, such as a script at the start. Fleet then notices it:
  - over IPv4 within the hour on 22, 5822, the ports on which the machine says that SSH listens, and those that answered before (`quick_check`);
  - over IPv4 within a day on the others: once a day it asks 22, 5822 and every TCP port that UFW's rules let everybody reach at the last check (at most 500, those of single rules first), without a login. On other ports than those two, only an SSH server's greeting counts;
  - over IPv6 within the hour, when a machine that looks from outside is chosen in Settings > Checks, and otherwise not before the next "Check it now", because the worker has no IPv6;
  - on a port that was opened after the last check and on which the machine does not say that SSH listens, also not before the next one.
- **Silence alone proves nothing.** Fleet calls an address closed only when the same ports had answered it earlier. When its own network breaks after that, on a machine that is closed already, silence looks the same. The log of the job says when a port last answered.
- **What no check sees:** an SSH server that greets only some clients or only after a knock, one that is reached over UDP, and one in a container.
- **Fleet logs in to every managed machine every 6 hours** and runs its own `fleet-audit` with sudo (`full_check`), which only reads. Every hour it does so for the parts about SSH and the firewall (`quick_check`). It finds a rule or an SSH server that a restart would load, and an opening over IPv6, within that time. `specs_refresh` still asks the public ports once a day, from outside.
  - The program is sent each time. The copy on the machine is never trusted, and the answer still is only as honest as the machine: whoever has root there can fake it.
  - It gives Fleet no right that it did not have: its key could log in with sudo before too. Who has the Fleet host has all servers, with or without this task.
  - A failed login changes nothing that is saved. The whole answer is kept in the database. `fleet-audit` leaves secrets out, but the answer names users, open ports and fingerprints of keys, so a backup of Fleet holds these too.

## Changes that Fleet makes to a firewall, users and keys

How they work: "Fixes" in `docs/architecture.md`.

- **The server refuses what the pages do not offer.** A finding that Fleet cannot fix, one that is gone, or one of a machine that Fleet does not check starts no job, also when a server function is called without a page. The same holds for confirming a preview, for running such a job again and for **This is expected**. Only a fix that failed or was cut off can be run again after its finding is gone, because its undo can still be armed.
- **Only the owner starts one, after the preview.** No task and no check does. The job makes only what was shown: when the machine answers something else by then, it stops.
- **Whatever can close the way in is undone by the machine unless Fleet gets in again** over a new connection through the tailnet. The undo is armed on the machine before the change and survives a restart and the end of the worker.
- **Refused on the machine itself, and not only in the app:** every change of rules after which the tailnet would lose SSH, or after which the internet would reach SSH on a machine that was closed, also when a rule only goes away, removing a rule of Fleet, locking `root` or the admin user, and taking out a key with which Fleet or the owner log in.
- **Nothing is deleted.** A locked user keeps its files, a stopped container its data, and a key that was taken out is kept in `/var/lib/fleet/removed-access`, readable by root only. The folder never holds a password.
- **Locking a user is not cleaning up after an intruder.** Lines in `/etc/sudoers`, files that belong to it and services that run as it stay, and the preview says so. Somebody who had root may have left other ways in: such a machine has to be set up anew.
- **An undo of rules or of SSH puts the whole files back.** What somebody changes in them by hand while it is armed is lost when it runs. The preview says so.
- **An open connection stays open** when its key is taken out.
- **The commands for the Fleet host pass the same refusals,** because nothing undoes them there.
- **Names, comments and paths from a machine never reach a shell or a template.** They go to the programs as JSON in base64, and into the inventory marked as unsafe. A command that the owner is shown has them only when they consist of plain letters (`isPlainText`), and else a placeholder.
- **Only over the tailnet.** A machine that Fleet reaches through the home gateway is refused, because the change could not prove the way in that has to stay.

## What the checks can and cannot tell

How they work: "Checks" in `docs/architecture.md`.

- **They find changes, not intruders.** Whoever has root on a machine can make its answer look right. Only the look from outside does not depend on it, and it sees only TCP ports.
- **The machine that looks from outside is believed.** One that somebody has broken into can say "silent" for every port. It gets only addresses and ports, Fleet logs in there as it does for its own audit, and the program runs without sudo. Choose one that is not the most exposed.
- **Everything a machine says is hostile text.** Control and direction characters are replaced, long texts are cut with a hash of the whole so that a change behind the cut still counts, and a list has at most 500 entries.
- **A job of Fleet never ends an open finding.** The comment `fleet` on a rule of the firewall is text that anybody with root can write. So a rule counts as Fleet's work only when a job that succeeded says that it made it, or the role `firewall` lists it. When the machine does not say whether public SSH is closed, Fleet takes it for closed, both here and before it changes a rule.
- **"Never closed" has to be proven.** Public SSH that is open is an unfinished setup only while every check since the first one found port 22 open to the whole internet, and the machine says that it was never locked down. One sign that it was closed ends that for good, also one look from outside without an answer. The one exception is a lockdown that was never confirmed, when the machine has recorded that it undid exactly that change. From then on, a machine that hides the mark of its lockdown changes nothing: open SSH is critical, told at once, and called a possible break-in. Everything that is not known counts as closed before.
- **Accepting is bound to what was shown**, so a second change cannot slip in behind the first.

## Published container ports

Docker sends traffic for a published port through `FORWARD`, past UFW's `INPUT` rules, so UFW alone leaves it public: with
all incoming traffic denied, a container published with `-p 8088:80` answered from the internet over IPv4. Fleet's rules
are in `DOCKER-USER`, which Docker checks before its own and never empties. They are kept in UFW's `after.rules` and
`after6.rules` ([template](../bootstrap/roles/firewall/templates/docker-rules.j2)).

- **They load before Docker is installed.** An unused chain does no harm, and no panel is public even for a moment. This
  matters most for Dokploy: until someone creates the admin account, anyone who reaches port 3000 can.
- **They do not cover the tailnet.** Port 3000 answers any tailnet device that the Tailscale policy lets through, over
  plain HTTP.
- **80 and 443 mean the port on the host** (`--ctorigdstport`). `DOCKER-USER` runs after the address was rewritten, so
  `--dport` would see the container's port, and `-p 8080:80` would become public on an `app` machine.
- **There are two paths, and both need rules.** On a network without IPv6, `[::]:8080` is answered by `docker-proxy` on
  the host, so UFW's own rules decide. On a network with IPv6, the packet goes through `DOCKER-USER` in ip6tables.
- **Everything is dropped except from known inside interfaces**: `tailscale0`, `docker0`, `docker_gwbridge` and `br-*`.
  The other way, listing the public interfaces, would miss a second one, such as a provider's private network, and any
  added later. A mistake now closes a port instead of opening it. Only traffic to Docker's networks or to a published
  port is dropped, so other forwarding on the machine is left to UFW.
- **Docker Swarm works with these rules.** Ports published through its ingress network pass `docker_gwbridge` and are
  closed to the internet like any other. Services still reach each other and the internet. 2377, 7946 and 4789 are
  ordinary listeners on the host, so UFW closes them.
- **Interfaces named `br-*` count as Docker's own.** The role stops if the interface to the internet has such a name,
  because every container port would be open.
- **Docker networks with a custom interface name** are still closed to the internet, but their containers cannot use
  another container's published port through the host's address.
- **`ufw disable` also opens a locked down machine.** `fleet_ssh_port` answers from the internet at once. The next `quick_check`, within the hour, finds that UFW is off and sends a critical message.
- `ufw disable` leaves the IPv4 Docker rules in place until the next restart. Container ports on IPv6 and Swarm's 2377
  are public at once, and after the restart every published port is, and containers reach Tailscale SSH and the log servers.
- **A reload must not open the machine.** `ufw reload` removes every rule and loads them again, and for 0.6 to 1.1
  seconds every port answered from the internet, container ports too. A connection made then stayed open afterwards. A
  single probe after the reload does not see this: probe every 25 ms while it runs. The role installs
  `/etc/ufw/before.init` and `after.init`. The first puts a guard in the `mangle` table before UFW stops, which drops
  new connections. It lets through those from the inside interfaces and, until lockdown, those to SSH. The second takes
  it down when the rules are loaded, or at once when the command was `ufw disable` or `ufw reset`. It reads the command
  from the process that started it, because a reload looks the same as those two from inside the hook. After a reload
  that was cut off the guard stays: closed, not open. An earlier version waited 10 seconds and then opened the machine
  if UFW was off, which is also how a reload that was cut off looks. Ports 80 and 443 on an `app` machine do not accept
  new connections for that second.
- **The loaded rules are compared in full and in order** with the template. A rule put in front of Fleet's by hand,
  such as `-I DOCKER-USER 1 -j RETURN`, opened every container port while the role reported no change.

## The sudo password of the first login

`install.sh` may need it to become root the first time. It goes only through the input of ssh, and is held in the memory
of `install.sh` and, until it has been checked, of one shell on the machine.

- Not in arguments, which every local user can see in `ps`, and not in the environment, which child processes inherit.
- Not in a file on either side, the log or the journal. sudo logs the command it runs, never its input.
- Whoever controls the first login's account on the machine can take it, as with any password typed into sudo there.

## Passwords and keys in the setup of a machine

What the screens at `/machines/<id>/setup` do. How a login is kept while it is queued is under "The first login".

- **A password is sent twice,** after the owner has seen the fingerprint: with `startLoginTest`, and with `startSetup` after the
  review. Fleet erases it after each. Both are a `POST`, so it is in no address. In between it is only in the
  memory of the page, not in the browser's storage or the query cache.
- No answer of a server function has a password. The form comes back empty.
- **An input that is refused does not reach the log.** Zod names the field and never repeats the value. Keep it so: do not
  turn on `reportInput`.
- `everyEntrance` does not see any of this. `setUpMachine.spec.ts` searches the answers, the log of `web` and every file of the data
  folder for the password.
- **A join key is shown once.** `createJoinKey` answers a `POST`, and the page keeps it outside the query cache.
- The commands to copy hold only values whose schema allows no character that a shell reads (name, user, port, address), and
  keys that Fleet and Tailscale made.

## Containers must not use the machine's Tailscale SSH rights

Tailscale SSH on port 22 trusts the machine's tag, not the program that connects. On the Fleet host, which the
policy lets log in to every server, an unprivileged container was root on a server with `ssh root@<server>` and no
key. The rule in the chain `fleet-tailnet` drops traffic from containers to port 22 that leaves through `tailscale0`, on IPv4
and IPv6.

- **The rule is in the `mangle` table, not in `DOCKER-USER`.** Each time `tailscaled` starts, also after an upgrade of its package,
  it puts its chain `ts-forward` first in `FORWARD`. That chain accepts everything that leaves through `tailscale0`, so a rule
  in `DOCKER-USER` was never reached, and any container could log in to the servers. Every forwarded packet passes `mangle` before
  the filter table, and a packet dropped there is gone, whatever the order of the chains is. Neither Docker nor Tailscale
  writes to `FORWARD` in that table.
- **After a restart of the machine the order is a matter of luck.** With the rule in `DOCKER-USER`, containers got through after 6 of 6
  restarts on Ubuntu 24.04 and 5 of 6 on Debian 13. A restart of Docker closed it again. So one good result proves nothing.
- **Test it with a connection from a container,** after a restart of `tailscaled`. That the rule is there proves nothing.
- **No other rule depends on that order.** `ts-forward` and `ts-input` accept only what comes in on `tailscale0`, which Fleet allows
  anyway, what leaves through it, and Tailscale's own UDP port. Traffic from the internet still reaches Fleet's rules.
- **This does not stop a local user of the Fleet host**, or a container with `--network host`. Only the admin
  user should have an account there.
- `fleet_ssh_port` on servers is not blocked for containers. It needs a key.
- **Fleet's worker is the one exception,** for the first login to a machine that joined the tailnet with one command. The rule
  before the drop rule lets through only what comes from the bridge `br-fleet-worker` and leaves through `tailscale0` to a
  tailnet IPv4 address on TCP port 22. It matches the bridge and not a source address, which a container could forge.
- **What this widens:** whoever controls the worker can be root on every server with `tag:server`, also one that Fleet has never set
  up. Before, it was root only on machines that have Fleet's key. The owner accepted that a takeover of the Fleet
  host is a takeover of all servers.
- **The worker is alone on its network `fleet-worker`.** `web` is not on it, because `web` answers requests. Any container that joins
  this network gets the same rights, so nothing else may. Only somebody with the Docker socket can do that, and they are root anyway.
- **The worker asks the web app through a file, not through a network.** Before each heartbeat it asks for `/healthz` through the Unix socket `web.sock` in the volume `fleet-web-socket`. So `web` stays off `fleet-worker`, and the worker off `fleet-private`.
  The socket passes on `GET /healthz` and refuses everything else before the app sees it. What it passes on goes through `src/start.ts` like all requests, and a connection without an address is never signed in. `everyEntrance.test.ts` tries the other addresses.
  Only user 1000 in the two containers and root can open the volume. Whoever can write there can answer in place of a `web` that is down, and so keep the external service quiet. They could send the signal themselves anyway: the worker can read its address. While `web` runs, it checks every 10 seconds that requests through the file arrive in its own process, and otherwise logs a warning and makes the file again. It cannot see a program that passes its check on to it and answers the worker by itself.
  The volume takes at most 64 KB and 16 files, because it outlives a container that restarts. `/tmp` of each container has no limit of its own: what is in it counts for the memory limit of that container, and is gone when it restarts.
- The exception is only on the Fleet host: `fleet_firewall_allows_worker_ssh`, which only `central.yml` sets.

**The same chain keeps containers away from the log servers,** ports 5514 and 9427, on every machine:

| Container | Rule |
|---|---|
| On another machine | Drops what leaves through `tailscale0` to the port, as for 22 |
| On the log machine itself | None in this chain: such a packet is for the machine, not passed on. UFW lets in nothing from containers, and the units of the log server answer only to the tailnet and the machine (`IPAddressDeny`), also with a rule of yours in UFW or without UFW. A forged address of the tailnet is dropped by Tailscale |

- **5514 because syslog has no login.** 9427 has one, but no container has a reason to go there: `vlagent` runs outside containers. With the rule, a token that leaked into a container is of no use there.
- **Fleet's worker may reach 9427,** in the same way as 22 and only from the Fleet host, because it asks each log server whether it answers and reads the logs there. It may not reach 5514, and `web` reaches neither.
- A container with `--network host` is not stopped, as with 22.
- **What else is closed on these two ports:** every service of another tailnet machine for containers, and everything that a machine forwards into the tailnet for other devices, such as a subnet router for a device at home that sends syslog. Port 22 is the same. Such a device has to send to a program on the machine, or be on the tailnet itself.

## Fleet's SSH keys

With its key, Fleet can become root on every machine that it set up. **Whoever has the data folder and
one of the files with the secret key has all of them.** So does whoever controls the worker.

| What | Where |
|---|---|
| Private keys, ed25519 and RSA 4096 | `/data/keys/`, mode 0600 in a folder with 0700, locked with AES-256-GCM. The worker makes them at its first start |
| `FLEET_SECRET_KEY`, which opens them | `/opt/fleet/settings.env` and `/etc/fleet/private/secret-key.env`, only for root. The role makes it once and keeps both the same. The updater copies it from the first into `/opt/fleet/.env`. All three are outside the data folder |
| Unlocked, during a job | In a folder for that job in the worker's `/tmp`, which is in memory. Deleted at the end |

- **Neither place is enough alone.** Copies of the database have no private key, and the data folder does not have the
  secret key.
- `web` gets `FLEET_SECRET_KEY` too, because it locks the passwords below. It has no reason to open the SSH keys, but could.
- The key stays on each machine after the setup, for the admin user, who has sudo without a password.
- **The setup takes it away from root, or from whoever the first login was,** as its last work (`removeSetupKey`), once two new logins as the admin user have worked, and with the same undo as every change of who gets in. Other keys in that file stay. A failure is only logged: the check "Fleet's key still lets root in" then reports it, with **Fix it**. Not on a Proxmox node, whose cluster also uses the file of root.
- Every machine has the same key. Replacing it is not built.

### Private keys of certificates

Whoever has the private key of a certificate can pretend to be that site until the certificate ends. No certificate exists yet. This is where the keys will be:

| Where | Who can read them |
|---|---|
| `/data/certificates/<ID of the certificate>`, mode 0600 in a folder with 0700, locked with AES-256-GCM like the SSH keys | Whoever has the data folder and the secret key, and whoever controls `web` or the worker. Only the worker has a reason to |
| Dokploy's database, on the Fleet host, in clear | Whoever controls Dokploy, has its full API key, or is root there |
| `/etc/dokploy/traefik/dynamic/certificates/` on the machine of the site, in clear | **Every user of that machine,** because Dokploy writes the key with mode 0644 (`KNOWN_ISSUES.md` 610) |

- **Never in Fleet's database,** so they are in no backup of Fleet. After a loss Fleet gets new certificates.
- The ID is checked before it becomes the name of a file.
- Answers of Dokploy have the key in them. The client gives on only ID, name and server, and its errors have no text of Dokploy.

### The home gateway

A machine at home without Tailscale is reached through another one there. Fleet logs in on that one with its own key, as the admin user, on port 5822, and asks its SSH server only to pass a connection on (`ssh -W`). The login behind it
is a second SSH connection from the worker to the other machine, encrypted all the way.

**Why not Tailscale SSH.** It allows this forwarding too (tried on 2026-12-31 with Tailscale 1.106.6, from `tag:fleet` as root, with an `accept` rule). But it would make every machine at home depend on a rule in the
policy that Fleet needs otherwise only for a first login, log in to the gateway as root, and not work with a Proxmox node as gateway. A subnet router is not needed either: it would open the home to every device that the policy lets in.

What somebody who took over the gateway gets from Fleet, and what not:

| Can | Cannot |
|---|---|
| See which addresses and ports at home Fleet connects to, when, and how much goes through | Read or change what goes through |
| Cut the connections, and say that a device is on, off or fast | Get Fleet's key. It is never sent there, and no agent is forwarded |
| Stand in between at the **first** contact with a machine, and get the password that the owner sends, when the owner confirms a wrong fingerprint | Stand in between later: another host key is refused before the login |
| Name any public address as that of the home, so that Fleet connects to more than 100 ports there, twice at most in a run. A run is once a day, with **Run now**, and with **Check now** at most once an hour | Choose the ports, or name an address of a rented machine in Fleet |
| Reach the home network, as before | Reach the tailnet further than `tag:server` in your policy allows |

- So the fingerprint matters more there than anywhere: compare it at the machine itself.
- Each host key has a name of its own in the file that ssh reads, so the gateway cannot show its key for that of the machine behind it.
- `sshd` on the gateway must allow TCP forwarding, which is its default. That is no right that the admin user would not have: it has a shell and sudo.
- fail2ban on a machine behind the gateway sees the address of the gateway. After several refused logins it bans that one.

**The address of a home** is saved, logged and shown nowhere, also not in a failure or a notification. The worker holds it in memory during a look. What answers there is on the page of the gateway.

### The first login

- **The owner confirms the fingerprint first.** Fleet reads it without a login, and stops before any login when it is not the
  one it is compared with (`findKnownFingerprint` in `src/server/ssh/access.ts`):
  - A key with which a login to the machine has worked counts for **every** address and port of the machine, because they all lead to one
    SSH server. Another key at a new address is an alarm too, which says where the known one is from. The login counts also when
    the check of the machine after it fails. At an address without a proven key of its own, the last login that worked decides.
  - A key that was only read counts for **that address and port** alone. It never raises an alarm for another address: a mistyped address can be
    a stranger's server, and a false alarm there would teach the owner to click through a real one.
  - Without either, it is a first contact, and the page says that no login has worked with it yet.
  - The alarm stays, and both keys are kept, until a login with the new one has worked. The owner can send one after the alarm, for a
    test or a setup. When it fails, reading again raises the alarm again. A known key with which no login ever worked is replaced
    as soon as the owner sends a login.
- **The confirmed fingerprint belongs to the job.** The job keeps that
  fingerprint and accepts no other one, also when it is read again later, for every address of the machine, and stops before it sends anything when another one answers.
  So Fleet may try its login at a public address where it never logged in, such as to see whether a machine has undone a lockdown (`askFromAnywhere`). A port that only
  answers proves nothing but that: Fleet then calls SSH open, and never says that the machine went back. After one refusal it tries no such address again, and a port with another key only once.
- **A password is never in the database, a log or the arguments of a program.** `web` locks it into a file in
  `/data/queued-logins`. The worker hands it to `sshpass` through a pipe, adds Fleet's key to the machine and then erases it.
  A sudo password stays until the job ends. When none was entered for a user other than root, the password of the login
  is tried for sudo, and it stays that long too, but only when sudo asks for one. Both are gone after a cancel, and the worker removes what was left while it runs and when it starts.
- One attempt with one method, never several keys. See "Setting up a machine" in `docs/architecture.md`.

**The user of the first login stays after a setup,** when it is not root and not the admin user, such as `ubuntu`. It has Fleet's
key, the key of the provider and often sudo. Turning off an account without being asked could lock the owner out, so the page of
the machine shows the command and a button.

- The button locks the password, lets the account expire and takes away its shell. The normal SSH server and sudo refuse it
  because of the expiry. Tailscale SSH does not look at that, only the missing shell stops it. The files stay.
- Then it ends what the user runs: its sessions, its own services and everything else in the process list. **The expiry is
  what keeps all of that from coming back:** cron, `at` and the user's own systemd ask PAM first and are refused, also when a
  SFTP session through Tailscale SSH makes systemd try. So files that somebody puts in `~/.config/systemd` that way do not run.
- This is the last step, after Fleet's second login, because the timer cannot bring programs back. That the user's services ran
  without a login ("lingering") is remembered in `/var/lib/fleet/login-undo/<user>.had-lingering`, so that a repeated job still
  shows the whole command that turns the user on again.
- **Left alone: programs in containers, and services of the machine that have programs of this user,** such as a
  unit with `User=<user>` or a pool of PHP. The first user of an image often has the
  same number, 1000, so ending every process with that number would stop unrelated apps. A service was set up by somebody with
  root, and would start its programs again. `cron`, `atd`, `ssh` and `tailscaled` do not count, because they run what the user asked for. The job names those services. A program that the user put into a process namespace
  of its own, outside of its session, is not found either.
- A connection that forwards ports through Tailscale SSH and is open already stays open, because it belongs to `tailscaled`. One
  through the normal SSH server is ended.
- **SFTP and port forwarding through Tailscale SSH stay possible** for people whom the Tailscale policy lets log in as this user.
  Only deleting the user ends that.
- Fleet proves its own login before and after. In between, a timer on the machine turns the user on again.
- **Never root or the admin user,** also not under another name with the same number. SSH refuses root after the setup, and
  its password is a last way in at the console of the provider.

### The Tailscale client

The owner enters it in Settings > Integrations, and it is kept like the keys of Porkbun: see "Keys of outside services". The
installer can bring one too, as `FLEET_TAILSCALE_CLIENT_ID` and `_SECRET` in `settings.env`. **What was entered in Fleet comes first,**
also when it cannot be opened. It needs the scope `auth_keys` with `tag:server`. `devices:core:read` is optional, and only reads: names, addresses, owners and last contact of every device on the tailnet, also of phones. Fleet keeps those that it does not know in `discovered_item`. Whoever has the client can add machines with that tag to the tailnet. Fleet makes a key for each machine that works once
and for 15 minutes.

**The test makes a real key:** ephemeral, for one use and one second, and deletes it at once.

`web` uses the client for the command with which the owner joins a machine by hand. That key works once, for an hour, and is in one
answer to the signed-in owner. Fleet does not save or log it. **An accepted
risk:** whoever takes over `web` can open the client and add devices with `tag:server` from anywhere, until the client is
revoked at Tailscale. The form is in `web`, so it needs the client anyway, and a job that hands the key back would have to store it.

**A machine is found on the tailnet by its name,** through the resolver of the Fleet host, so the client needs no right to list
devices. A name proves nothing: the owner still confirms the fingerprint, and Fleet never takes over an address that it knows
from another machine.

**A tailnet name goes to another resolver only when Tailscale's gives no answer,** such as while Tailscale is stopped. The resolver of
the machine then sees the name. It cannot send Fleet to a wrong machine: Fleet takes only Tailscale addresses from the answer, and
logs in only where the host key is the one that the owner confirmed.
