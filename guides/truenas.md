---
title: A TrueNAS system
version: 2.0.0
created: 2026-12-31 10:29 CST
modified: 2026-12-31 11:41 CST
tested:
tested_versions:
---

**Your part:** add the machine, and connect TrueNAS in Pulse with a key that can only look. Fleet reads everything from Pulse and never gets the key. It shows the pools, disks, apps and alerts, and tells you when a pool fails. It never sets TrueNAS up, never changes or updates it, and starts and stops nothing there.

## Steps

1. **You:** choose **Add a machine**, say whether it is rented or at home, and what hardware it is. Under **What is it for?** choose **TrueNAS**. Enter its address, such as `192.168.1.20`.
2. **You:** let Pulse reach it. Pulse runs on the machine of Fleet, so a TrueNAS system at home needs to be on your tailnet: install the app "Tailscale" in TrueNAS, with "Userspace" off and "Host Network" on. Afterwards `tailscale0` is under "Network > Interfaces".
3. **You:** [make a key](#make-a-key) in TrueNAS and [connect it in Pulse](#connect-it-in-pulse).
4. **You:** when the hostname in TrueNAS is not the name of the machine in Fleet, open **Discovered** and link the system to it. Pulse tells Fleet no address, so this is needed once.
5. **Fleet:** shows what Pulse says on the tab **TrueNAS** of the machine, within two minutes.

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
