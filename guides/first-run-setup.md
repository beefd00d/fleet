---
title: First-run setup
version: 1.0.0
created: 2026-12-30 06:45 CST
modified: 2026-12-30 06:45 CST
tested:
tested_versions:
---

**Your part:** check one form, and enter two keys. About 10 minutes. Everything is under **Settings > Setup**, each part has **Skip**, and you can come back at any time.

Dokploy, Pulse, alerts and a place for backups are not part of this yet. Fleet has no screens for them.

## This machine

1. **You:** check the name, the location and the identifier of the central machine. Under **What is it?** choose **VPS** or **Dedicated server**.
2. **You:** press **Register**.

## Reserved names

**You:** when you have machines with names already, enter them, one name on each line. Add the identifier after it when it has one. Fleet then does not suggest these names. Press **Save names**.

```text In Fleet, under Reserved names
copper app01.nyc
marble
```

When you add one of these machines to Fleet later, enter its name and tick **Yes, this is copper**.

## Tailscale

With this, Fleet adds new machines to your tailnet. Without it, a setup does not join them, and public SSH stays open.

1. **You:** open [Access controls](https://login.tailscale.com/admin/acls/file) at Tailscale. Add the tag that Fleet gives to every machine. When `tagOwners` is there already, add only the line in the middle:
   ```json In Tailscale's Access controls
   "tagOwners": {
     "tag:server": ["autogroup:admin"],
   },
   ```
2. **You:** on the same page, check two things. The rules must let you and the central machine reach `tag:server`. The policy of a new tailnet lets everything through. And to log in with plain `ssh atlas`, add this to the list `ssh`:
   ```json In Tailscale's Access controls
   {
     "action": "accept",
     "src":    ["autogroup:admin"],
     "dst":    ["tag:server"],
     "users":  ["autogroup:nonroot"],
   },
   ```
   Without it, port 5822 with your key still works.
3. **You:** create an OAuth client on [Tailscale's page for clients](https://login.tailscale.com/admin/settings/oauth):
   - **Auth Keys: Write**, with the tag `tag:server`
   - **Devices, Core: Read**. Optional now, and needed later for monitoring
4. **You:** copy the **Client ID** and the **Client secret** into Fleet. Tailscale shows the secret once. Press **Test and save**.
5. **Fleet:** tests the client with a key that it deletes at once, and says what is missing.

## Porkbun

With this, Fleet creates the names of your machines in DNS. Without it, that step is skipped, and you can run it later.

1. **You:** create a key on [Porkbun's page for API keys](https://porkbun.com/account/api), with the DNS permission only. It has to cover the domain of your machines, such as `example.dev`. When Porkbun has API access switched off for that domain, turn it on there.
2. **You:** copy the **API key** and the **Secret key** into Fleet and press **Test and save**.
3. **You:** Fleet now shows the address from which Porkbun sees it. Limit the key to this address at Porkbun.

## Afterwards

- **You:** press **Download all guides** on the page **Guides**, and keep the file outside Fleet. You need "Locked out" most when Fleet does not work.
- **You:** add a machine: [Adding a new VPS](adding-a-new-vps.md).
- The keys can be tested, replaced and removed in **Settings > Integrations**.
