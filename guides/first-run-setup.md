---
title: Getting started
version: 1.4.0
created: 2026-12-30 06:45 CST
modified: 2027-01-01 16:47 CST
tested:
tested_versions:
---

**Your part:** check one form, and enter two keys and one address. About 15 minutes.

The dashboard has a panel **Getting started** at the top. It lists what is not set up yet, and each line leads to the page where you enter it. A line goes away when its part works.

- **Skip** takes a line away without doing it. **Show skipped** lists those lines again, and **Bring back** undoes it.
- When nothing is left, the panel is gone. Everything stays on its own page, where you can enter or change it at any time. The form for the Fleet host is also linked from **Add a machine** until it is registered.

Dokploy is not part of Fleet yet. These are not in the panel, and each has a page of its own:

- Messages to you: enter an address in **Settings > Notifications**. Until then Fleet sends nothing, also not about a critical finding.
- Backups: Fleet makes one each night, on its own machine only. They are in **Settings > Backups**. Keep a copy elsewhere: [Building Fleet's own machine again](without-fleet.md#building-fleets-own-machine-again).
- Pulse: **Settings > Integrations** shows the command that installs it.
- The timezone in which Fleet shows all times: **Settings > General**.

## Fleet host

The Fleet host is the machine that Fleet runs on. Register it, so that it is in your list like the others.

1. **You:** choose **Fleet host** in the panel, and check the name, the location and the identifier. Under **What is it?** choose **VPS** or **Dedicated server**.
2. **You:** press **Register**.

## Reserved names

**You:** when you have machines with names already, enter them in **Settings > General**, one name on each line. Add the identifier after it when it has one. Fleet then does not suggest these names. Press **Save**.

```text In Fleet, under Reserved names
copper app01.nyc
```

When you add one of these machines to Fleet later, enter its name and tick **Yes, this is copper**.

## Tailscale

With this, Fleet adds new machines to your tailnet. Without it, a setup does not join them, and public SSH stays open. It is in **Settings > Integrations**, as are the next two.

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

   When yours does not, and you want Pulse, add this to the list `grants`. Without it no machine but the Fleet host can report to Pulse, and a setup skips that step:
   ```json In Tailscale's Access controls
   {"src": ["tag:server"], "dst": ["tag:fleet"], "ip": ["tcp:8445"]},
   ```
   Nobody has tried this rule yet, because the tests could not change a policy.
3. **You:** in Tailscale's [list of machines](https://login.tailscale.com/admin/machines), open the menu of the Fleet host, edit its tags and give it `tag:fleet`. Fleet still opens for you, because the installer has saved your login. Turn off its key expiry there if you have not done so.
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

## Heartbeat

With this, an outside service tells you when Fleet itself is down. Nothing else can.

1. **You:** create a free check at [healthchecks.io](https://healthchecks.io), with a period of 1 minute and a grace time of 5 minutes.
2. **You:** copy its address into Fleet and press **Test and save**. **Fleet:** sends a test signal, and then one every minute.

More is in [Uptime monitoring](uptime-monitoring.md#the-heartbeat).

## Afterwards

- **You:** press **Download all guides** on the page **Guides**, and keep the file outside Fleet. You need "Locked out" most when Fleet does not work.
- **You:** add a machine: [Adding a new VPS](adding-a-new-vps.md).
- The keys can be tested, replaced and removed in **Settings > Integrations**.
