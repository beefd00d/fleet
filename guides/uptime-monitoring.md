---
title: Uptime monitoring
version: 1.5.0
created: 2026-12-31 21:13 CST
modified: 2027-01-01 18:40 CST
tested:
tested_versions:
---

**Your part:** create one free check at an external service, and choose what Fleet monitors. This takes about 5 minutes.

## The heartbeat

When the Fleet host, the machine that Fleet runs on, is down, Fleet cannot tell you. So it sends a signal to an external service, and that service alerts you when the signals stop. Set this up before any monitor.

1. **You:** create a free account at [healthchecks.io](https://healthchecks.io) and add a check. Set its period to 1 minute and its grace time to 5 minutes. A shorter grace time causes an alert at every Fleet update.
2. **You:** choose there how it alerts you, for example by email. If you can, use a different method than in **Settings > Notifications**.
3. **You:** copy the check's ping URL, which starts with `https://hc-ping.com/`, into **Settings > Integrations** under **Heartbeat**, and press **Test and save**. Treat the URL like a password: anyone who has it can keep the check from alerting you.
4. **Fleet:** sends a test signal, and then one every minute.

Fleet's worker sends the signal, and only after it has written to the database and the web app has responded. If the worker hangs, the web app is down, the disk fills up, or the whole Fleet host goes down, the signals stop and the external service alerts you. While the web app is down, that alert is the only way you find out, because you cannot open Fleet.

The worker checks the web app directly on the Fleet host. So you get no alert if Fleet works but you cannot reach it, for example because of Tailscale, your own device or the certificate.

If you change how often Fleet sends it in **Settings > Schedules**, change the check's period to the same interval. Restarting the Fleet host can cost one signal. With a longer interval, one missed signal causes a false alert unless the grace time at the external service is longer than the interval.

## Adding a monitor

1. **You:** open **Uptime** and press **Add monitor**, or choose one of the suggestions. The suggestions come from the names that point to your machines and from the ports that were open at the last check.
2. **You:** choose what to check:
   - **Website:** a response with the status code you expect.
   - **Port:** a connection to one TCP port. Choose **Closed** for a port that must not be reachable, such as a database. Fleet then tells you when it opens.
   - **Ping:** whether the machine responds at all.
3. **You:** choose where to check from. The Fleet host always checks. Add two or three other machines that are far apart, so that a problem near one of them does not cause an alert.
4. **You:** press **Try it**. Fleet checks once from each location and shows what it found. Nothing is saved yet.
5. **You:** press **Save**.

Nothing is installed on the other machines. The checks use programs that are already there. A machine never checks its own public address, because that does not show what visitors get.

Machines at home are turned off as locations by default. A check from there shows your home's address to the website it checks.

## What the states mean

- **Up:** it works from every location that could check.
- **Partial:** it fails from some locations, but not from most. No alert is sent.
- **Down:** it failed from more than half of the locations, twice in a row. After a first failure, Fleet checks again within 30 seconds, regardless of the interval. You get one message, and another when it works again.
- **Unknown:** no location could check. This does not cause an alert, because nothing is known about the target.

If all monitors of a machine fail together, you get one message for the machine. A port that should be closed does not count for this. It has its own message, which says that the port is open.

## Pausing the alerts

Press **Pause alerts** on a monitor, or on the **Uptime** tab of a machine for all of its monitors. The checks continue. If something is still down when the pause ends, you get the message then.

Fleet pauses them automatically while a job or an update is running on the machine.

## If something looks wrong

- **All websites go down at the same time:** the Fleet host's connection may be the cause. Add a second location.
- **A location says that it cannot check:** the text next to it gives the reason, for example that `curl` is not on that machine. Other locations continue.
- **A location refuses Fleet's login:** it no longer counts, and Fleet does not try again automatically. Fix the login, then test it on that machine's page.
- **"Fleet cannot check some of your monitors":** this is a problem in Fleet, not in your websites. The worker log has the reason.
- **An outage over IPv6 stays open although it is no longer checked:** the only location with IPv6 is gone or has lost it. Fix it, or choose a different one. To end the outage manually, change the address family or turn off the monitor.
- **A website's nameservers do not respond:** your visitors cannot find it either. Check the domain's DNS provider.
- **A website with a login is down:** it responds with 401 or 302. Press **Try it** and use the code that it shows.
- **A monitor in your tailnet fails from only one location:** the Tailscale policy may not allow that machine to reach the target.
- **The external service sends an alert although Fleet works:** see **Settings > Integrations** under **Heartbeat** for the reason.
