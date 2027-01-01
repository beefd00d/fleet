---
title: Uptime monitoring
version: 1.4.0
created: 2026-12-31 21:13 CST
modified: 2027-01-01 16:59 CST
tested:
tested_versions:
---

**Your part:** create one free check at an outside service, and choose what Fleet checks. About 5 minutes.

## The heartbeat

When the machine that Fleet runs on is down, Fleet cannot tell you. So it sends a signal to an outside service, and that service tells you when the signals stop. Set this up before any monitor.

1. **You:** create a free account at [healthchecks.io](https://healthchecks.io) and add a check. Set its period to 1 minute and its grace time to 5 minutes. A shorter grace time raises the alarm at every update of Fleet.
2. **You:** choose there how it tells you, for example by email. Use another way than the one in **Settings > Notifications** when you can.
3. **You:** copy the address of the check, which starts with `https://hc-ping.com/`, into **Settings > Integrations** under **Heartbeat**, and press **Test and save**. Treat the address as a password: whoever has it can keep the check quiet.
4. **Fleet:** sends a test signal, and then one every minute.

Fleet's worker sends the signal, and only after it has written to the database and the web app has answered. If the worker hangs, the web app is down, the disk fills up, or the whole machine goes down, the signals stop and the outside service alerts you.

The worker asks the web app directly on the machine, so the signals go on when Fleet works but you cannot reach it, for example because of Tailscale, your own device or the certificate.

If you change how often Fleet sends it in **Settings > Schedules**, change the period of the check too.

## Adding a monitor

1. **You:** open **Uptime** and press **Add monitor**, or choose one of the suggestions. They come from the names that point at your machines and from the ports that were open at the last check.
2. **You:** choose what to check:
   - **Website:** an answer with the status code you expect.
   - **Port:** a connection to one TCP port. Choose **Closed** for a port that nobody may reach, such as a database. Fleet then tells you when it opens.
   - **Ping:** whether the machine answers at all.
3. **You:** choose from where. The machine that Fleet runs on always checks. Add two or three other machines far apart, so that a fault near one of them raises no alarm.
4. **You:** press **Try it**. Fleet checks once from each place and shows what it found. Nothing is saved yet.
5. **You:** press **Save**.

Nothing is installed on the other machines. They use the programs that are there already. A machine never checks its own public address, because that says nothing about visitors.

Machines at home are off as places. A check from there shows the address of your home to the website it checks.

## What the states mean

- **Up:** it works from every place that could check.
- **Partial:** it fails from some places, but not from most. No alarm is sent.
- **Down:** it failed from more than half of the places, twice in a row. After a first failure Fleet looks again within 30 seconds, whatever the interval is. One message is sent, and one when it works again.
- **Unknown:** no place could check. That is no alarm, because nothing is known about the target.

When all monitors of a machine fail together, you get one message for the machine. A port that should be closed does not count for this. Its own message says that the port is open.

## Pausing the alerts

Press **Pause alerts** on a monitor, or on the **Uptime** tab of a machine for all of its monitors. The checks go on. When something is still down at the end of the pause, you get the message then.

Fleet pauses them by itself while a job or an update runs on the machine.

## If something looks wrong

- **Every website is down at once:** the connection of the machine that Fleet runs on can be the cause. Add a second place.
- **A place says that it cannot check:** the text next to it has the reason, for example that `curl` is not on that machine. Other places go on.
- **A place refuses Fleet's login:** it does not count any more, and Fleet does not try again by itself. Repair the login, then test it on the page of that machine.
- **"Fleet cannot check some of your monitors":** this is a fault of Fleet and not of your websites. The log of the worker has the reason.
- **An outage over IPv6 stays open although nobody checks it any more:** the only place with IPv6 is gone or has lost it. Repair it, or choose another one. To end the outage by hand, change the address family or switch the monitor off.
- **The name servers of a website give no answer:** your visitors cannot find it either. Look at the DNS provider of the domain.
- **A website with a login is down:** it answers with 401 or 302. Press **Try it** and take over the code that it shows.
- **A monitor in your tailnet fails from one place only:** the Tailscale policy may not allow that machine to reach the target.
- **The outside service raises an alarm while Fleet works:** look at **Settings > Integrations** under **Heartbeat** for the reason.
