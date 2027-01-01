---
title: First-run setup
version: 1.7.0
created: 2026-12-30 06:45 CST
modified: 2027-01-01 16:03 CST
tested:
tested_versions:
---

**Your part:** check one form, and enter the keys of three services and one address. The last part, the location lookup, needs nothing. About 20 minutes. Everything is under **Settings > Setup**, each part has **Skip**, and you can come back at any time.

These come afterwards, each on a page of its own:

- Messages to you: enter an address in **Settings > Notifications**. Until then Fleet sends nothing, also not about a critical finding.
- Backups: Fleet makes one each night, on its own machine only. They are in **Settings > Backups**. Keep a copy elsewhere: [Building Fleet's own machine again](without-fleet.md#building-fleets-own-machine-again).
- Pulse: **Settings > Integrations** shows the command that installs it.

## This machine

1. **You:** check the name, the location and the identifier of the central machine. Under **What is it?** choose **VPS** or **Dedicated server**.
2. **You:** press **Register**.

## Reserved names

**You:** when you have machines with names already, enter them, one name on each line. Add the identifier after it when it has one. Fleet then does not suggest these names. Press **Save**.

```text In Fleet, under Reserved names
copper app01.nyc
```

When you add one of these machines to Fleet later, enter its name and tick **Yes, this is copper**.

## Tailscale

With this, Fleet adds new machines to your tailnet. Without it, a setup does not join them, and public SSH stays open.

1. **You:** open [Access controls](https://login.tailscale.com/admin/acls/file) at Tailscale. Add the tags of Fleet. When `tagOwners` is there already, add only the two lines in the middle:
   ```json In Tailscale's Access controls
   "tagOwners": {
     "tag:fleet":  ["autogroup:admin"],
     "tag:server": ["autogroup:admin"],
   },
   ```
2. **You:** add this to the list `ssh` there. Fleet needs it for a machine whose own SSH does not work. Keep `accept`: with `check`, Tailscale waits for you in a browser.
   ```json In Tailscale's Access controls
   {
     "action": "accept",
     "src":    ["tag:fleet"],
     "dst":    ["tag:server"],
     "users":  ["root"],
   },
   ```
   To log in yourself with plain `ssh atlas`, add this too. Without it, port 5822 with your key still works.
   ```json In Tailscale's Access controls
   {
     "action": "accept",
     "src":    ["autogroup:admin"],
     "dst":    ["tag:server", "tag:fleet"],
     "users":  ["autogroup:nonroot"],
   },
   ```
   The other rules must let you reach `tag:fleet` and `tag:server`, and let `tag:fleet` reach `tag:server`. The policy of a new tailnet lets everything through.

   When yours does not, and you want Pulse, add this to the list `grants`. Without it no machine but the central one can report to Pulse, and a setup skips that step:
   ```json In Tailscale's Access controls
   {"src": ["tag:server"], "dst": ["tag:fleet"], "ip": ["tcp:8445"]},
   ```
   Nobody has tried this rule yet, because the tests could not change a policy.
3. **You:** in Tailscale's [list of machines](https://login.tailscale.com/admin/machines), open the menu of the central machine, edit its tags and give it `tag:fleet`. Fleet still opens for you, because the installer has saved your login. Turn off its key expiry there if you have not done so.
4. **You:** create an OAuth client on [Tailscale's page for clients](https://login.tailscale.com/admin/settings/oauth):
   - **Auth Keys: Write**, with the tag `tag:server`
   - **Devices, Core: Read**. Optional. With it Fleet shows which machines are online and when a key expires
5. **You:** copy the **Client ID** and the **Client secret** into Fleet. Tailscale shows the secret once. Press **Test and save**, or **Test and replace** when the installer has saved one.
6. **Fleet:** tests the client with a key that it deletes at once, and says what is missing.

## Porkbun

With this, Fleet creates the names of your machines in DNS. Without it, that step is skipped, and you can run it later.

1. **You:** create a key on [Porkbun's page for API keys](https://porkbun.com/account/api), with the DNS permission only. It has to cover the domain of your machines, such as `example.dev`. When Porkbun has API access switched off for that domain, turn it on there.
2. **You:** copy the **API key** and the **Secret key** into Fleet and press **Test and save**.
3. **You:** Fleet now shows the address from which Porkbun sees it. Limit the key to this address at Porkbun.

## Dokploy

With this, a setup also prepares the machine for Dokploy, so that you can run apps on it. Fleet then also suggests records in DNS and monitors for the domains of your apps. Without it, that step is skipped, and you can do it later on the page of each machine.

1. **You:** open your Dokploy panel. The form in Fleet has a link to it. The first time, create your account there at once, because whoever opens a new panel first becomes its admin.
2. **You:** in your profile there, look for the part **API keys** and press **Add API key**. Create two keys, and leave the rate limit off:
   - one with the access **Read-only**. Fleet looks with it at any time
   - one with the access **Full access**. Fleet uses it only in jobs that you start
3. **You:** copy both into Fleet and press **Test and save**. Dokploy shows each of them once.
4. **Fleet:** tests both without changing anything in Dokploy, and refuses a read-only key that could change something.

When the form says that Fleet does not know where Dokploy is, run `install.sh` again on the central machine. It adds only what is missing.

Fleet makes one SSH key in Dokploy with the name **Fleet**. Keep it: Dokploy logs in with it to every machine that Fleet adds there. Do not change the SSH port or the user of these servers in Dokploy.

## Heartbeat

With this, an outside service tells you when Fleet itself is down. Nothing else can.

1. **You:** create a free check at [healthchecks.io](https://healthchecks.io), with a period of 1 minute and a grace time of 5 minutes.
2. **You:** copy its address into Fleet and press **Test and save**. **Fleet:** sends a test signal, and then one every minute.

More is in [Uptime monitoring](uptime-monitoring.md#the-heartbeat).

## Location lookup

Optional. Fleet finds the city of a new machine without any key, with the free database DB-IP City Lite on its own machine. You can add iplocate.io, MaxMind GeoLite2 or both, as the next two sections say, or press **Skip**.

## iplocate.io

With its key, Fleet also shows which provider hosts each public address and which network it belongs to, and suggests the provider when you add a machine.

Fleet then sends the public addresses of your machines to iplocate.io, each when you add it and once a day. It never sends those of machines at home.

1. **You:** create a free account at [iplocate.io](https://iplocate.io/signup) and confirm your email address. The free plan allows 1,000 requests a day, far more than Fleet needs.
2. **You:** copy the API key from the dashboard there. Do not restrict it to a website, because Fleet could not use it then.
3. **You:** paste it under **iplocate.io** and press **Test and save**.
4. **Fleet:** tests the key with the address of a public DNS server, and then looks up your machines.

When the key stops working, Fleet says why, and asks the fallback database until it works again.

## MaxMind GeoLite2

GeoLite2 can take the place of DB-IP City Lite as the fallback database. It also knows the network of an address. MaxMind receives no addresses of your machines.

1. **You:** create a free account at [MaxMind](https://www.maxmind.com/en/create-account) and accept the licence of GeoLite.
2. **You:** open [Manage License Keys](https://www.maxmind.com/en/accounts/current/license-key) and create a key. MaxMind shows it only once. Note the account ID too, which the account pages of MaxMind show.
3. **You:** enter both under **Keys of MaxMind** and press **Test and save**.
4. **You:** choose **MaxMind GeoLite2** under **Fallback database** and press **Save**.
5. **Fleet:** downloads the databases, and looks for a new version every day. Its licence does not allow a version that is older than 30 days, so Fleet deletes such a one and uses DB-IP City Lite until a download works again.

## Afterwards

- **You:** press **Download all guides** on the page **Guides**, and keep the file outside Fleet. You need "Locked out" most when Fleet does not work.
- **You:** add a machine: [Adding a new VPS](adding-a-new-vps.md).
- The keys can be tested, replaced and removed in **Settings > Integrations**.
