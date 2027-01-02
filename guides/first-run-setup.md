---
title: Getting started
version: 1.8.0
created: 2026-12-30 06:45 CST
modified: 2027-01-01 18:19 CST
tested:
tested_versions:
---

**Your part:** check one form, and enter the keys of three services and one URL. This takes about 20 minutes, without the two machines for the logs. The location lookup needs nothing.

The dashboard has a **Getting started** panel at the top. It lists what is not set up yet, and each line links to the page where you set it up. A line disappears when its part works.

- **Skip** removes a line without setting it up. **Show skipped** lists those lines again, and **Bring back** undoes it.
- When nothing is left, or only the location lookup without any key, the panel disappears. Everything stays on its own page, where you can enter or change it at any time. The form for the Fleet host is also linked from **Add a machine** until the Fleet host is registered.

These are not in the panel, and each has its own page:

- Notifications: enter an address in **Settings > Notifications**. Until then, Fleet does not send any messages, even for a critical finding.
- Backups: Fleet makes one every night, only on the Fleet host, the machine that Fleet runs on. They are in **Settings > Backups**. Keep a copy elsewhere: [Rebuilding the Fleet host](without-fleet.md#rebuilding-the-fleet-host).
- Pulse: **Settings > Integrations** shows the command that installs it.
- The timezone in which Fleet shows all times: **Settings > General**.

## Fleet host

The Fleet host is the machine that Fleet runs on. Register it so that it is in your list like the others.

1. **You:** choose **Fleet host** in the panel, and check the name, the location and the identifier. Under **What is it?** choose **VPS** or **Dedicated server**.
2. **You:** press **Register**.

## Reserved names

**You:** if you already have machines with names, enter them in **Settings > General**, one per line. If a machine has an identifier, add it after the name. Fleet then does not suggest these names. Press **Save**.

```text In Fleet, under Reserved names
copper app01.nyc
```

When you add one of these machines to Fleet later, enter its name and tick **Yes, this is copper**.

## Tailscale

With this, Fleet adds new machines to your tailnet. Without it, a setup does not add them, and public SSH stays open. It is in **Settings > Integrations**, as are all parts after it.

1. **You:** open [Access controls](https://login.tailscale.com/admin/acls/file) at Tailscale. Add Fleet's tags. If `tagOwners` is already there, add only the two lines in the middle:
   ```json In Tailscale's Access controls
   "tagOwners": {
     "tag:fleet":  ["autogroup:admin"],
     "tag:server": ["autogroup:admin"],
   },
   ```
2. **You:** add this to the list `ssh` there. Fleet needs it for a machine whose own SSH does not work. Keep `accept`: with `check`, Tailscale waits for you to approve the login in a browser.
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
   The other rules must allow you to reach `tag:fleet` and `tag:server`, and `tag:fleet` to reach `tag:server`. The policy of a new tailnet allows everything.

   If yours does not, and you want Pulse, add this to the list `grants`. Without it, only the Fleet host can report to Pulse, and a setup skips that step:
   ```json In Tailscale's Access controls
   {"src": ["tag:server"], "dst": ["tag:fleet"], "ip": ["tcp:8445"]},
   ```
   This rule has not been tried yet, because the tests could not change a policy.
3. **You:** in Tailscale's [list of machines](https://login.tailscale.com/admin/machines), open the menu of the Fleet host, edit its tags and give it `tag:fleet`. You can still open Fleet, because the installer has saved your login. Turn off its key expiry there if you have not done so.
4. **You:** create an OAuth client on [Tailscale's OAuth clients page](https://login.tailscale.com/admin/settings/oauth):
   - **Auth Keys: Write**, with the tag `tag:server`
   - **Devices, Core: Read**. Optional. With it, Fleet shows which machines are online and when a key expires
5. **You:** copy the **Client ID** and the **Client secret** into Fleet. Tailscale shows the secret once. Press **Test and save**, or **Test and replace** if the installer has already saved a client.
6. **Fleet:** tests the client with a key that it deletes immediately, and says what is missing.

## Porkbun

With this, Fleet creates the DNS names of your machines. Without it, that step is skipped, and you can run it later.

1. **You:** create a key on [Porkbun's API keys page](https://porkbun.com/account/api), with the DNS permission only. It must cover the domain of your machines, such as `example.dev`. If API access is turned off for that domain at Porkbun, turn it on there.
2. **You:** copy the **API key** and the **Secret key** into Fleet and press **Test and save**.
3. **You:** Fleet now shows the address that Porkbun sees it from. Restrict the key to this address at Porkbun.

## Dokploy

With this, a setup also prepares the machine for Dokploy, so that you can run apps on it. Fleet then also suggests DNS records and monitors for your apps' domains. Without it, that step is skipped, and you can run it later on each machine's page.

1. **You:** open your Dokploy panel. The form in Fleet has a link to it. The first time, create your account there immediately, because anyone who opens a new panel first becomes its admin.
2. **You:** in your profile there, find the **API keys** section and press **Add API key**. Create two keys, and leave the rate limit off:
   - one with **Read-only** access. Fleet reads Dokploy with it at any time
   - one with **Full access**. Fleet uses it only in jobs that you start
3. **You:** copy both into Fleet and press **Test and save**. Dokploy shows each key only once.
4. **Fleet:** tests both without changing anything in Dokploy, and refuses a read-only key that could change something.

If the form says that Fleet does not know where Dokploy is, run `install.sh` again for the Fleet host. It adds only what is missing.

Fleet creates one SSH key in Dokploy, named **Fleet**. Keep it: Dokploy uses it to log in to every machine that Fleet adds there. Do not change the SSH port or the user of these servers in Dokploy.

## Heartbeat

With this, an external service tells you when Fleet itself is down. Nothing else can.

1. **You:** create a free check at [healthchecks.io](https://healthchecks.io), with a period of 1 minute and a grace time of 5 minutes.
2. **You:** copy its ping URL into Fleet and press **Test and save**. **Fleet:** sends a test signal, and then one every minute.

For more, see [Uptime monitoring](uptime-monitoring.md#the-heartbeat).

## Log servers

With two log servers, you can read the errors of all machines in Fleet, also when a machine is down. They need two machines of their own: [Log servers](log-servers.md). The line disappears when both are installed.

## Location lookup

Optional. Fleet finds the city of a new machine without any key, with the free database DB-IP City Lite on the Fleet host. You can add iplocate.io, MaxMind GeoLite2 or both, as the next two sections explain. The line disappears when what you added works.

## iplocate.io

With its API key, Fleet also shows which provider hosts each public address and which network it belongs to, and suggests the provider when you add a machine.

Fleet then sends the public addresses of your machines to iplocate.io, each one when you add it and then once a day. It never sends the addresses of machines at home.

1. **You:** create a free account at [iplocate.io](https://iplocate.io/signup) and confirm your email address. The free plan allows 1,000 requests a day, far more than Fleet needs.
2. **You:** copy the API key from the dashboard there. Do not restrict it to a website, because Fleet cannot use a restricted key.
3. **You:** paste it under **iplocate.io** and press **Test and save**.
4. **Fleet:** tests the key with the address of a public DNS server, and then looks up your machines.

If the key stops working, Fleet says why, and uses the fallback database until the key works again.

## MaxMind GeoLite2

GeoLite2 can replace DB-IP City Lite as the fallback database. It also identifies the network of an address. Fleet does not send your machines' addresses to MaxMind.

1. **You:** create a free account at [MaxMind](https://www.maxmind.com/en/create-account) and accept the GeoLite license.
2. **You:** open [Manage License Keys](https://www.maxmind.com/en/accounts/current/license-key) and create a key. MaxMind shows it only once. Note the account ID too, which MaxMind's account pages show.
3. **You:** enter both under **MaxMind keys** and press **Test and save**.
4. **You:** choose **MaxMind GeoLite2** under **Fallback database** and press **Save**.
5. **Fleet:** downloads the databases, and checks for a new version every day. The license does not allow a version that is older than 30 days, so Fleet deletes an older one and uses DB-IP City Lite until a download works again.

## Afterwards

- **You:** press **Download all guides** on the **Guides** page, and keep the file outside Fleet. You need "Locked out" most when Fleet is down.
- **You:** add a machine: [Adding a new VPS](adding-a-new-vps.md).
- You can test, replace and remove the keys in **Settings > Integrations**.
