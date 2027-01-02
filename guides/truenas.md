---
title: A TrueNAS system
version: 3.3.0
created: 2026-12-31 10:29 CST
modified: 2027-01-01 18:19 CST
tested:
tested_versions:
---

**Your part:** add the machine, and give Fleet a temporary key. Fleet shows every change before it makes one. It installs the Tailscale app, creates a read-only user for Pulse, has TrueNAS send its logs to your log servers, and deletes the temporary key. You can also do all of it [manually](#do-it-manually). After that, Fleet reads everything from Pulse. It shows the pools, disks, apps and alerts, and tells you when a pool fails. It never updates TrueNAS, and does not start or stop anything there.

## Steps

1. **You:** choose **Add a machine**, and select whether it is rented or at home and what hardware it is. Under **What is it for?** choose **TrueNAS**. Enter its address, such as `192.168.1.20`.
2. **You:** check what Fleet needs:
   - TrueNAS 25.04 or newer, with a pool chosen under "Apps". Fleet sets up the logs only on 25.10 or newer.
   - In Fleet, under **Settings > Integrations**, the Tailscale OAuth client and the Pulse access. The client must be allowed to assign the tag `tag:server`.
   - A Tailscale policy that allows the Fleet host, the machine that Fleet runs on, to reach `tag:server`. Pulse runs on the Fleet host.
   - For the logs, both [log servers](log-servers.md), and a Tailscale policy that allows `tag:server` to reach `tag:server` on port 5514. Without log servers, Fleet leaves this part out. Set TrueNAS up again when you have them.
   - At home, a [home gateway](machines-at-home.md), so that Fleet reaches TrueNAS before it is on your tailnet.
3. **You:** [make a temporary key](#make-a-temporary-key).
4. **You:** on the **TrueNAS** tab of the machine, open **Set up with a temporary key** and press **Read the certificate**. Compare every character with [the one in TrueNAS](#read-the-fingerprint-of-the-certificate), and press **The fingerprint matches**.
5. **You:** enter your TrueNAS user and the temporary key, and press **Show what Fleet would change**.
6. **You:** read the list, and press **Make these changes**.
7. **Fleet:** makes the changes, deletes the temporary key, and then tries to log in with it, which must fail. The job's page says **The temporary key is deleted**.
8. **You:** if the hostname in TrueNAS differs from the machine's name in Fleet, open **Discovered** and link the system to the machine. Pulse does not give Fleet an address, so this is needed once.
9. **Fleet:** shows the data from Pulse on the **TrueNAS** tab within two minutes.

TrueNAS sends its own logs and its audit logs, such as logins and changes. The logs of its apps stay in TrueNAS.

## Make a temporary key

The temporary key has full access to TrueNAS, so create a new one that nothing else uses.

1. **You:** log in to TrueNAS as a full administrator, such as `truenas_admin`.
2. **You:** open the menu of your user at the top right, choose "My API Keys", and then "Add". Name it `fleet-setup`.
3. **You:** copy the key. TrueNAS shows it only once.

Fleet forgets the key after it has shown the changes. When you approve them, the page sends it again. If you leave the page before that, delete the key in TrueNAS.

## If the setup stops

The job's page says whether the temporary key still exists. If it does, delete it under "My API Keys", or press **Start again** and use it for another try. It also says whether Fleet has erased its own copy. If not, Fleet keeps trying.

You can start again as often as you want. Fleet checks first, and does only what is missing.

- **"This is not an administrator's key":** the key's user needs the role "Full Admin".
- **"Something has changed since you approved the changes":** someone changed TrueNAS or Pulse in the meantime. Review the new list.
- **"Does Pulse already have this system?":** Pulse has a connection that may be this system, but Fleet cannot tell. Check its address in Pulse. If it is this system, choose it, and Fleet corrects it. If none is, delete the key `fleet-pulse` in TrueNAS and check again. A connection that needs that key then stops working until you give it a new one in Pulse.
- **"TrueNAS has no pool for apps yet":** open "Apps" in TrueNAS and choose one.
- **The app did not join your tailnet:** check its log in TrueNAS. Delete the app there before you start again.
- **"File exists" while installing the app:** TrueNAS was turned off during an installation. This attempt has cleaned that up, so start again.
- **Fleet cannot install the app at all:** [install it manually](#install-tailscale-manually) and start again, or choose **Continue without the Tailscale app**. Pulse must then be able to reach TrueNAS in another way.
- **"Pulse cannot reach TrueNAS":** Pulse runs on the Fleet host. Check that your Tailscale policy allows the Fleet host to reach TrueNAS. Fleet has deleted the key it created for Pulse.
- **"TrueNAS has no room":** TrueNAS sends its logs to at most two servers, and Fleet does not replace any of yours. Remove one in TrueNAS and start again, or leave it as it is. One of them can be the old address of a log server that joined your tailnet again. Nothing responds at that address, so remove it.
- **"Nothing arrived yet":** TrueNAS is set up, but no line from it arrived within two minutes. Check that the log servers are running, and that your Tailscale policy allows `tag:server` to reach port 5514 of `tag:server`. After TrueNAS restarts, its first lines can take a few minutes.
- **TrueNAS was off or did not respond:** check under "My API Keys" when it is running again. After a power failure, a key that was just deleted may be back. Fleet could not undo anything. Check for the key `fleet-pulse` too. The next setup replaces it.

## Do it manually

The result is the same, without a temporary key.

1. **You:** [install Tailscale](#install-tailscale-manually), unless Pulse can already reach TrueNAS.
2. **You:** [make a key](#make-a-key) in TrueNAS and [connect it in Pulse](#connect-it-in-pulse).
3. **You:** [send the logs](#send-the-logs-manually) to both log servers.

## Install Tailscale manually

1. **You:** in the Tailscale admin console, open "Settings > Keys" and choose "Generate auth key". Make it a one-time key, and give it the tag `tag:server`.
2. **You:** in TrueNAS, open "Apps > Discover Apps", search for "Tailscale" and choose "Install".
3. **You:** enter the name of the machine as "Hostname" and the key as "Auth Key". Leave "Userspace" off and "Host Network" on.
4. **You:** press "Install" and wait until the app is running. The system is then in Tailscale's list of machines.

## Make a key

In the TrueNAS web interface:

1. **You:** open "Credentials > Users" and choose "Add". Name the user `pulse`.
2. **You:** choose "TrueNAS Access", and the role "Readonly Admin". No other role is needed.
3. **You:** give the user a long random password. You will not need it. Leave "SMB Access" off. After saving the user, you can edit it and choose "Disable Password".
4. **You:** select the user in the list and choose "Add API Key". Name it `pulse`, do not set an expiry date, and save it.
5. **You:** copy the key. TrueNAS shows it only once.

## Read the fingerprint of the certificate

TrueNAS creates its own certificate, so only you can confirm that it is the right one. The fingerprint shows it.

**You:** in the TrueNAS shell, under "System > Shell", run this. It works for the certificate that TrueNAS created itself:

```sh On TrueNAS
openssl x509 -noout -fingerprint -sha256 -in /etc/certificates/truenas_default.crt
```

The list of certificates in TrueNAS shows a shorter fingerprint of a different type, which does not match.

## Connect it in Pulse

1. **You:** in Pulse, open "Settings > Infrastructure", choose "Add infrastructure" and then TrueNAS.
2. **You:** enter the address where Pulse can reach TrueNAS as the host, `443` as the port, and the user `pulse` and its key.
3. **You:** paste the fingerprint into "TLS fingerprint", and turn on "Skip TLS verification" too. Pulse then accepts the certificate that TrueNAS created itself, and still refuses every other one. With only one of the two, Pulse either cannot connect or trusts any certificate.
4. **You:** test the connection, and add it.

When you renew the TrueNAS certificate, change the fingerprint in Pulse. Until then, the page in Fleet says that its data is outdated.

## Send the logs manually

TrueNAS must be on your tailnet, because the log servers are reachable only there.

1. **You:** in Fleet, look up the Tailscale address of both log servers. It starts with `100.`.
2. **You:** in TrueNAS, open "System > Advanced Settings", and choose "Configure" under "Syslog".
3. **You:** add both log servers, each as its address with the port, such as `100.64.0.5:5514`, and choose "TCP" for both. Keep the servers that you added yourself. TrueNAS accepts at most two.
4. **You:** turn on "Include Audit Logs", and save.

Your own servers in this list receive the audit logs too.

## What Fleet tells you

- **Immediately:** a pool that is no longer usable, such as one that is `FAULTED` or `SUSPENDED`, and a new open port at a public address.
- **On the dashboard and in the daily summary:** a pool that lost a disk, a disk that fails or has errors, a replication that failed, and critical TrueNAS alerts.
- **On the dashboard only:** a pool that is nearly full.
- **On the TrueNAS tab only:** services that should be running but are not, apps with their updates, and virtual machines.

Pulse does not report whether a newer version of TrueNAS is available. Check in TrueNAS, under "System > Update".

If TrueNAS has a public address, Fleet also tries its usual ports and the ports of its apps from outside, as often as the full check runs. It never logs in.

## If something goes wrong

- **"Pulse does not read this TrueNAS system yet":** check the connection in Pulse, and the **Discovered** page.
- **Outdated data:** the last data from Pulse stays on the page, with its time, until TrueNAS responds to Pulse again.
- **A failed replication that you deleted or fixed:** it disappears when TrueNAS ends its own alert. You can also dismiss the alert there.

## Extra: a key in Fleet

You do not need this. By default, Fleet does not keep a TrueNAS key. With a key of its own, Fleet also reads TrueNAS directly every 5 minutes. That adds whether a newer version is available, which processor it has, replications that are off or never ran, and a warning if the key itself has too many permissions.

1. **You:** create a second user and key as above, with the name `fleet`. Fleet needs TrueNAS 25.04 or newer.
2. **You:** at home, first set up a machine there as the [home gateway](machines-at-home.md), unless TrueNAS is on your tailnet.
3. **You:** on the **TrueNAS** tab, under **Optional: an API key for Fleet**, enter the user and the key, and press **Save**. Fleet saves the key encrypted and never shows it.
4. **Fleet:** shows the TrueNAS certificate. It has not sent the key yet.
5. **You:** compare it as described in the next section, and press **Trust this certificate**.

If "TrueNAS refuses the API key", it is wrong, was deleted, or belongs to another user. Create a new one and press **Replace**. When you no longer need it, press **Remove**, and delete the key in TrueNAS too.

## Compare the certificate

[Read the fingerprint](#read-the-fingerprint-of-the-certificate) and compare every character with the one on the **TrueNAS** tab. When the certificate changes, Fleet stops sending the key and asks you again.
