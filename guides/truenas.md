---
title: A TrueNAS system
version: 3.2.0
created: 2026-12-31 10:29 CST
modified: 2027-01-01 09:00 CST
tested:
tested_versions:
---

**Your part:** add the machine, and give Fleet a temporary key. Fleet shows every change before it makes one. It installs the Tailscale app, gives Pulse a user that may only look, has TrueNAS send its logs to your log servers, and deletes the temporary key. You can also do all of it [by hand](#do-it-by-hand). After that Fleet reads everything from Pulse. It shows the pools, disks, apps and alerts, and tells you when a pool fails. It never updates TrueNAS, and starts and stops nothing there.

## Steps

1. **You:** choose **Add a machine**, say whether it is rented or at home, and what hardware it is. Under **What is it for?** choose **TrueNAS**. Enter its address, such as `192.168.1.20`.
2. **You:** check what Fleet needs:
   - TrueNAS 25.04 or newer, with a pool chosen under "Apps". Fleet sets up the logs only on 25.10 or newer.
   - In Fleet, under **Settings > Integrations**, the client of Tailscale and the access to Pulse. The client may give the tag `tag:server`.
   - Your Tailscale policy lets the machine of Fleet reach `tag:server`. Pulse runs there.
   - For the logs, both [log servers](log-servers.md), and a Tailscale policy that lets `tag:server` reach `tag:server` on port 5514. Without log servers Fleet leaves this part out. Set TrueNAS up again when you have them.
   - At home, a [home gateway](machines-at-home.md), so that Fleet reaches TrueNAS before it is on your tailnet.
3. **You:** [make a temporary key](#make-a-temporary-key).
4. **You:** on the tab **TrueNAS** of the machine, open **Set up with a temporary key** and press **Read the certificate**. Compare every sign with [the one in TrueNAS](#read-the-fingerprint-of-the-certificate), and press **It is the same**.
5. **You:** enter your user of TrueNAS and the temporary key, and press **Show what Fleet would change**.
6. **You:** read the list, and press **Make these changes**.
7. **Fleet:** makes the changes, deletes the temporary key, and tries a login with it that must fail. The page of the job says **The temporary key is gone**.
8. **You:** when the hostname in TrueNAS is not the name of the machine in Fleet, open **Discovered** and link the system to it. Pulse tells Fleet no address, so this is needed once.
9. **Fleet:** shows what Pulse says on the tab **TrueNAS**, within two minutes.

TrueNAS sends its own logs and its audit logs, such as logins and changes. The logs of its apps stay in TrueNAS.

## Make a temporary key

The temporary key can do everything in TrueNAS, so make a new one that nothing else uses.

1. **You:** log in to TrueNAS as a full administrator, such as `truenas_admin`.
2. **You:** open the menu of your user at the top right, choose "My API Keys", and then "Add". Name it `fleet-setup`.
3. **You:** copy the key. TrueNAS shows it only once.

Fleet forgets the key after it has shown the changes. When you approve them, the page sends it once more. If you leave the page before that, delete the key in TrueNAS.

## If the setup stops

The page of the job says whether the temporary key still exists. If it does, delete it under "My API Keys", or press **Start again** and use it for another try. It also says whether Fleet has erased its own copy. If not, Fleet goes on trying.

Start again as often as you want. Fleet looks first, and does only what is missing.

- **"This is no key of an administrator":** the user of the key needs the role "Full Admin".
- **"Something is different since you approved the changes":** somebody changed TrueNAS or Pulse in between. Look at the new list.
- **"Does Pulse have this system already?":** Pulse has a connection that Fleet cannot tell apart from this system. Look at its address in Pulse. Choose it when it is this system, and Fleet corrects it. If none is, delete the key `fleet-pulse` in TrueNAS and look again. A connection that needs that key stops working then, until you give it a new one in Pulse.
- **"TrueNAS has no pool for apps yet":** open "Apps" in TrueNAS and choose one.
- **The app did not join your tailnet:** look at its log in TrueNAS. Delete the app there before you start again.
- **"File exists" when the app is installed:** TrueNAS was turned off during an installation. This try has cleaned that up, so start again once more.
- **Fleet cannot install the app at all:** [install it by hand](#install-tailscale-by-hand) and start again, or choose **Go on without the Tailscale app**. Pulse must then reach TrueNAS in another way.
- **"Pulse cannot reach TrueNAS":** Pulse runs on the machine of Fleet. Check that your Tailscale policy lets it reach TrueNAS. Fleet has deleted the key that it made for Pulse.
- **"TrueNAS has no free place":** TrueNAS sends its logs to two servers at most, and Fleet replaces none of yours. Remove one in TrueNAS and start again, or leave it so. One of them can be the old address of a log server that joined your tailnet again. Nothing answers there, so remove it.
- **"Nothing arrived yet":** TrueNAS is set, and no line of it came within two minutes. Check that the log servers run, and that your Tailscale policy lets `tag:server` reach port 5514 of `tag:server`. After a restart of TrueNAS its first lines can need some minutes.
- **TrueNAS was off or did not answer:** Look under "My API Keys" when it runs again. After a loss of power, a key that was just deleted can be back. Fleet could not take anything back. Look for the key `fleet-pulse` too. The next setup replaces it.

## Do it by hand

The result is the same, without a temporary key.

1. **You:** [install Tailscale](#install-tailscale-by-hand), unless Pulse reaches TrueNAS already.
2. **You:** [make a key](#make-a-key) in TrueNAS and [connect it in Pulse](#connect-it-in-pulse).
3. **You:** [send the logs](#send-the-logs-by-hand) to both log servers.

## Install Tailscale by hand

1. **You:** in the admin console of Tailscale, open "Settings > Keys" and choose "Generate auth key". Use it once only, and give it the tag `tag:server`.
2. **You:** in TrueNAS, open "Apps > Discover Apps", search for "Tailscale" and choose "Install".
3. **You:** enter the name of the machine as "Hostname" and the key as "Auth Key". Leave "Userspace" off and "Host Network" on.
4. **You:** press "Install" and wait until the app runs. The system is then in the list of Tailscale.

## Make a key

In the web page of TrueNAS:

1. **You:** open "Credentials > Users" and choose "Add". Name the user `pulse`.
2. **You:** choose "TrueNAS Access", and the role "Readonly Admin". No other role is needed.
3. **You:** give the user a long random password. Nobody needs it. Leave "SMB Access" off. When the user is saved, you can edit it and choose "Disable Password".
4. **You:** select the user in the list and choose "Add API Key". Name it `pulse`, leave it without an end date, and save it.
5. **You:** copy the key. TrueNAS shows it only once.

## Read the fingerprint of the certificate

TrueNAS makes its own certificate, so nobody but you can say that it is the right one. The fingerprint proves it.

**You:** in the shell of TrueNAS, under "System > Shell", run this. It works for the certificate that TrueNAS made itself:

```sh On TrueNAS
openssl x509 -noout -fingerprint -sha256 -in /etc/certificates/truenas_default.crt
```

The list of certificates in TrueNAS shows a shorter fingerprint of another kind, which does not match.

## Connect it in Pulse

1. **You:** in Pulse, open "Settings > Infrastructure", choose "Add infrastructure" and then TrueNAS.
2. **You:** enter the address that Pulse can reach as the host, `443` as the port, and the user `pulse` and its key.
3. **You:** paste the fingerprint into "TLS fingerprint", and switch on "Skip TLS verification" too. Pulse then accepts the certificate that TrueNAS made itself, and still refuses every other one. With only one of the two, Pulse either cannot connect or trusts anybody.
4. **You:** test the connection, and add it.

When you renew the certificate of TrueNAS, change the fingerprint in Pulse. Until then the page in Fleet says that its data is old.

## Send the logs by hand

TrueNAS must be on your tailnet, because the log servers answer only there.

1. **You:** in Fleet, look up the Tailscale address of both log servers. It starts with `100.`.
2. **You:** in TrueNAS, open "System > Advanced Settings", and choose "Configure" under "Syslog".
3. **You:** add both log servers, each as its address with the port, such as `100.64.0.5:5514`, and choose "TCP" for both. Keep the servers that you added yourself. TrueNAS takes two at most.
4. **You:** turn on "Include Audit Logs", and save.

Your own servers in this list get the audit logs too.

## What Fleet tells you

- **At once:** a pool that nobody can use any more, such as one that is `FAULTED` or `SUSPENDED`, and a new open port at a public address.
- **On the dashboard and in the daily summary:** a pool that lost a disk, a disk that fails or has errors, a replication that failed, and critical alerts of TrueNAS.
- **On the dashboard only:** a pool that is nearly full.
- **On the tab TrueNAS only:** services that should run and do not, apps with their updates, and virtual machines.

Pulse does not pass on whether a newer version of TrueNAS is there. Look in TrueNAS, under "System > Update".

If TrueNAS has a public address, Fleet also tries its usual ports and those of its apps from outside, as often as the full check runs. It never logs in.

## If something goes wrong

- **"Pulse does not read this TrueNAS system yet":** look at the connection in Pulse, and on the page **Discovered**.
- **Old data:** what Pulse read last stays on the page, with its time, until TrueNAS answers Pulse again.
- **A failed replication that you deleted or fixed:** it goes when TrueNAS ends its own alert. You can also dismiss the alert there.

## Extra: a key in Fleet

You do not need this, and it goes beyond the plan of Fleet, which keeps no key of TrueNAS. With a key of its own, Fleet also asks TrueNAS directly every 5 minutes. That adds whether a newer version waits, which processor it has, replications that are off or never ran, and a warning when the key itself may do too much.

1. **You:** make a second user and key as above, with the name `fleet`. Fleet needs TrueNAS 25.04 or newer.
2. **You:** at home, first set up a machine there as the [home gateway](machines-at-home.md), unless TrueNAS is on your tailnet.
3. **You:** on the tab **TrueNAS**, under **Extra: a key in Fleet**, enter the user and the key, and press **Save**. Fleet saves the key encrypted and shows it nowhere.
4. **Fleet:** shows the certificate of TrueNAS. It has not sent the key yet.
5. **You:** compare it as in the next part, and press **Trust this certificate**.

If "TrueNAS refuses the API key", it is wrong or was deleted, or belongs to another user. Make a new one and press **Replace**. When you no longer need it, press **Remove**, and delete the key in TrueNAS too.

## Compare the certificate

[Read the fingerprint](#read-the-fingerprint-of-the-certificate) and compare every sign with the one on the tab **TrueNAS**. When the certificate changes, Fleet stops sending the key and asks you again.
