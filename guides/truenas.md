---
title: A TrueNAS system
version: 1.0.0
created: 2026-12-31 10:29 CST
modified: 2026-12-31 10:29 CST
tested:
tested_versions:
---

**Your part:** add the machine and give Fleet a key that can only look. Fleet shows its pools, disks, alerts and version, and tells you when a pool fails. It never sets TrueNAS up, never changes or updates it, and starts and stops nothing there.

Fleet needs TrueNAS 25.04 or newer.

## Steps

1. **You:** at home, first set up a machine there as the [home gateway](machines-at-home.md), unless TrueNAS is on your tailnet. Fleet reaches a private address only through it.
2. **You:** choose **Add a machine**, say whether it is rented or at home, and what hardware it is. Under **What is it for?** choose **TrueNAS**. Enter its address, such as `192.168.1.20`.
3. **You:** make a key as below. Then open the tab **TrueNAS** on the page of the machine, enter the user and the key, and press **Save**.
4. **Fleet:** connects within a minute and shows the certificate of TrueNAS. It has not sent the key yet.
5. **You:** [compare the certificate](#compare-the-certificate), then press **Trust this certificate**.
6. **Fleet:** reads TrueNAS now, and then every 5 minutes.

## Make a key

In the web page of TrueNAS:

1. **You:** open "Credentials > Users" and choose "Add". Name the user `fleet`.
2. **You:** choose "TrueNAS Access", and the role "Readonly Admin". No other role is needed, and Fleet warns you about a key that can do more.
3. **You:** give the user a long random password. Fleet does not need it. Leave "SMB Access" off. When the user is saved, you can edit it and choose "Disable Password".
4. **You:** select the user in the list and choose "Add API Key". Name it `fleet`, leave it without an end date, and save it.
5. **You:** copy the key. TrueNAS shows it only once.

Fleet saves the key encrypted and shows it nowhere.

## Compare the certificate

TrueNAS makes its own certificate, so nobody but you can say that it is the right one. The fingerprint proves it.

1. **You:** in the shell of TrueNAS, under "System > Shell", run this. It works for the certificate that TrueNAS made itself:

   ```sh On TrueNAS
   openssl x509 -noout -fingerprint -sha256 -in /etc/certificates/truenas_default.crt
   ```

2. **You:** compare every sign with the fingerprint on the tab **TrueNAS**. The list of certificates in TrueNAS shows a shorter fingerprint of another kind, which does not match.

When you renew or change the certificate, Fleet stops sending the key and asks you again. A certificate that is renewed every few months asks for this each time.

## What Fleet tells you

- **At once:** a pool that is no longer whole. You get one message, and the finding ends when the pool is healthy again.
- **On the dashboard and in the daily summary:** disks with errors, replications that failed, critical alerts of TrueNAS, and a key that is refused or can do too much.
- **On the dashboard only:** a pool that is nearly full.
- **On the page Updates:** a newer version. You install it in TrueNAS.
- **On the tab TrueNAS only:** services that should run and do not, apps, and virtual machines.

## If something goes wrong

- **"TrueNAS refuses the API key":** the key is wrong or was deleted, or the user is another one. Make a new key and press **Replace**.
- **"TrueNAS does not answer":** check the address, and the port of its web page over HTTPS. For a machine at home, check the home gateway too.
- **"Its address is a private one, and it is not at home":** Fleet cannot reach that network. Join TrueNAS to your tailnet with its Tailscale app, and add its Tailscale address on the tab **Addresses**.
- **Old data:** what Fleet read last stays on the page, with its time, until TrueNAS answers again.

## See it in Pulse too

This is not needed. Pulse can keep a history of the use. In Pulse, add a TrueNAS connection with a key of its own, made in the same way. Pulse tells Fleet only the hostname of TrueNAS and no address. When that is not the name of the machine in Fleet, the system is on the page **Discovered**: press **Link** there once.

## When you no longer need it

Press **Remove** on the tab **TrueNAS**, and delete the key in TrueNAS too.
