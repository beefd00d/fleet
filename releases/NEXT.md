## What changed

- **Dokploy is connected.** Enter two Dokploy API keys in **Settings > Integrations**. The setup of a machine then also prepares it for Dokploy, and **Prepare for Dokploy** on a machine's page does it later. This gives Dokploy SSH access as your user, so Dokploy can do anything on that machine.
  Ports 80 and 443 stay closed from outside on machines without the role Applications or Proxy. If Dokploy is down, the setup still closes public SSH, and the machine's page says what is missing.
- **Services** is a new page, and a tab on each machine. It lists Dokploy services and whether their containers really run, TrueNAS apps, and containers that Dokploy does not manage. The dashboard counts them. If Dokploy could not deploy an app, its machine shows a warning.
- **Fleet suggests DNS records and monitors** for your apps' domains in Dokploy. The check before a move says whether Dokploy has the domain on the new machine. Nothing is created until you click.
- **Log servers.** Fleet installs up to two log servers on machines with the role Logging, and every machine can send its logs to both. If one is down, each machine keeps the lines and sends them later, as long as its buffer has space. Logs are kept for up to 30 days, or until they use 70% of the disk.
  Fleet warns if a machine's logs stop arriving, and if lines were lost. It also warns if a log server fails again and again, or does not store new lines. If one log server is down, Fleet still finds silent machines with the other one. The guide "Log servers" has the steps. There is no page yet to read and search all logs.
- **Errors in logs.** With log servers, the dashboard shows each machine's errors from the last 24 hours, and the new **Errors** tab shows the latest ones, each message once with its count. You can hide a message. Two harmless lines that Debian 13 writes at each reload of systemd are counted separately. **Log lines can contain passwords:** Fleet reads them only when you ask, and deletes them after an hour.
- **TrueNAS can send its logs too.** The setup with a temporary key adds both log servers in TrueNAS and turns on its audit logs, after you approve it. Servers that you entered there stay. It needs TrueNAS 25.10 or newer. The logs of its apps stay in TrueNAS.
- **Notifications in the title bar.** The bell opens a panel with what Fleet told you, and with the short messages of this session. Mark them as read, or dismiss them. A finding that is still open cannot be dismissed. It has **Open the machine**, and **Fix it** if Fleet can fix it. Error messages now stay on the screen for 10 seconds.
- **Location lookup.** Enter a free iplocate.io API key in **Settings > Integrations**. The **Addresses** tab then shows the network and the hosting provider of each public address, and Fleet suggests the provider when you add a machine. Fleet sends your machines' public addresses to iplocate.io when you add them and once a day, but never the addresses of machines at home.
  Without a key, Fleet sends no address to iplocate.io.
- **Fallback database for locations.** Fleet uses it without an iplocate.io API key, or if iplocate.io returns no result. DB-IP City Lite stays the default and needs no key. You can choose MaxMind GeoLite2 instead, which needs a free account.
- **Graphs in Settings > Diagnostics** show which tasks and jobs take the most time in total, which take long each time, and how much runs at once compared with your limits, for the last 24 hours, 7, 30 or 90 days. Select a bar to show its work in the table, and a row to see when it became slower.
  Frequent tasks, such as reading Pulse, are counted from this update on, as hourly totals.
- **Settings > General is new.** It has the timezone, which was in **Settings > Schedules**, the number of machines and jobs that Fleet works on at once, which was in **Settings > Diagnostics**, and the reserved names.
- **Getting started replaces Settings > Setup.** This panel on the dashboard lists what is not set up yet: the Fleet host, reserved names, Tailscale, Porkbun, Dokploy, the heartbeat, log servers and the location lookup. Each line links to the page where you set it up, and **Skip** hides it.
  Anything you set up or skipped before stays that way. **If you had finished the setup, the panel still appears after this update,** because Dokploy and log servers are new: set them up, or press **Skip**.
  The panel disappears when nothing is left. The location lookup is optional, and does not make the panel appear while you use no key for it. The panel returns if a heartbeat signal fails, if a test of Tailscale, Porkbun or Dokploy in **Settings > Integrations** finds a problem, if the location lookup with your key fails, or if Fleet can no longer read
  saved credentials. An item that you skipped stays hidden until you save its credentials again.
- **The heartbeat now also covers the web app.** Fleet sends the signal only while its web app responds, so the external service also alerts you if only the web app is down. While the problem lasts, **Settings > Integrations** shows why no signal was sent, if the page still opens.
  The heartbeat does not detect that Fleet works but cannot be reached, for example because Tailscale on the Fleet host is down.
- **Fix it and This is expected have the same limits on the server as on the page.** Until now, some limits only hid the button. Fleet now refuses to fix a finding that it cannot fix, or to accept one on a machine that it does not check, and says why. This also
  applies to **Run again**. A fix that was interrupted can still be run again.
- **Benchmarks look like the rest of Fleet.** **Settings > Benchmarks** shows the locations of the network test as a list with **Edit** and **Remove**. On a machine's Benchmarks tab, the switches are now behind **Change** and take effect only after you press **Save**.
- **Findings now say what is wrong.** "Public SSH is closed: Port 22 over IPv4: Open to the internet" is now "Public SSH is open: port 22 over IPv4". This changes the titles of all checks in notifications, the daily summary and the history. What you accepted stays accepted, and nothing is reported again.
- **If you never closed public SSH on a machine,** Fleet now says that, and how to close it, in one finding instead of two. It is still critical, but no longer says that someone may have broken in. If public SSH was closed and is open now, Fleet warns of a break-in as before. In doubt it warns too, for example after a check from outside that got no response. The finding also says if IPv6 was not tested from outside.
- **A new check warns if the checks program on a machine is older than Fleet,** because some checks then cannot run. **Fix it** updates it. For the Fleet host, run `install.sh` again.
- **Notifications from before this update that are over are already marked as read** in the new panel. The others stay unread and show which of their findings are still open.
- **The texts in the web app are reworded** in plain, consistent English, including notifications and guides. Most terminal messages of `install.sh` and `fleet` are unchanged. The machine that Fleet runs on is now called the **Fleet host**. Some checks and buttons have new names. For example, **Bring it to the machine** is now
  **Apply to the machine**.
- **Schedules show what Fleet always skips.** If a scheduled task never runs on a machine, such as benchmarks on the Fleet host, its schedule now says **Not on this machine** and why. Until now it said **On**, and **Settings > Schedules** showed a next run.
- **`install.sh` names the right certificate limit.** If Let's Encrypt refuses a certificate, it now says whether the limit for the machine's name or for your whole tailnet is used up, and until when to wait. That time comes from Let's Encrypt and can move. It no longer ends with an error for this, and it still shows how to close public SSH.
- **A lockdown that fails ends sooner.** If `install.sh --lockdown` loses its connection, it says when the machine undoes the lockdown automatically. After that time, it also checks the public address and tells you if the undo ran.
- **Fleet names the users, SSH keys and rights to become root that it did not create.** Until now, a setup accepted them without a word, for example the user `ubuntu` from cloud-init with an SSH key and root without a password. They are now under "lists to review" on the **Checks** tab, with where they come from if Fleet knows it.
  Keep them, or untick them to get a finding with **Fix it**. **This also appears for machines that you set up before this update.** Fleet removes nothing by itself.
- **Lists to review are one line per machine,** with their number, on the **Checks** page, the machine's **Checks** tab and the dashboard. They do not change a machine's status.
- **Smaller changes:**
  - A check that cannot be read now says since when, also on the dashboard.
  - The **Overview** tab no longer says that SSH has not been checked over IPv6 after a check from outside did so.
  - With `IPV6=no` in UFW's settings, Fleet no longer says that everything over IPv6 is let in while the firewall blocks it.
  - After you change a firewall rule, the open **Firewall** tab shows the result without a reload.
  - After an update, a new setup or **Prepare for Dokploy** no longer reports Fleet's own firewall files and ports 80 and 443 as a possible break-in.
  - If a machine undoes a lockdown automatically because it was not confirmed, Fleet no longer calls its open SSH a possible break-in. This needs a setup with this version first.
  - A machine that has just started no longer gets a warning that its clock may be wrong.
  - **Settings > Health limits** looks like the other settings pages.
  - The finding about port 22 now says when the SSH server there is the machine's own, and how to close the port.
  - After `install.sh` restarts the Fleet host, the **Hardware** tab no longer warns about that restart. Restarts from before this update can still show a warning for up to 7 days.
  - In **Settings > Diagnostics**, the graphs of **Running at once** are easier to read over 7 days and longer, and reading TrueNAS without an API key no longer counts as a very short run.
  - A page that is open during an update notices sooner that it has to reload.
  - If a release has no signature, Fleet now says so, and that nothing was installed. When it accepts a signature, the updater's log says who signed the release.

Also in 0.3.0, but missing from its notes:

- A schedule can run on the last day of the month.
- Each schedule has the tag **On** or **Off**.
- If a setting was changed somewhere else while you had its form open, Fleet does not save your form over it, and tells you.
- You can see and edit the notification addresses that you have saved.

After the release of 0.3.0, its download from GitHub, its signature and a new installation were tested, on Ubuntu 24.04 and Debian 13.

## To do by hand

**1. Run `install.sh` again on the Fleet host** before you connect Dokploy or install log servers. Fleet learns from it where Dokploy is, its worker can then reach the log servers, and the machine gets the new `fleet-audit`. **Settings > Updates** shows the command below these notes. It also installs this version, so you do not need the update button. It upgrades all packages and restarts the machine if needed, so choose a quiet time.

**2. Before you install log servers, run the setup of each machine with containers again,** so that its containers cannot reach them. Open the machine's last setup on the **Jobs** tab and press **Run again**. If that setup had failed, this repeats only what was missing: press **Run again** once more when it has finished.
For a machine that you set up with `install.sh`, run `install.sh` again. Either way, this also installs all package updates and restarts the machine if needed. **Run again** also closes public SSH again if you had reopened it. Do one machine at a time, at a quiet time.

**3. Before you install log servers, check your Tailscale policy.** Unless it already lets your machines reach each other, add these grants. Without them, no machine can send its logs. These grants have not been tested:

`{"src": ["tag:server", "tag:fleet"], "dst": ["tag:server"], "ip": ["tcp:9427"]}`

`{"src": ["tag:server"], "dst": ["tag:server"], "ip": ["tcp:5514"]}`

**4. For the Fleet host's own logs,** run `install.sh --logs` from your workstation when both log servers are installed. **Settings > Integrations** shows the command.

**5. For a TrueNAS system that Fleet has already set up,** run its setup again when both log servers are installed.

If you neither connect Dokploy to Fleet nor install log servers, nothing is required after the update from 0.3.0. If you update from 0.2.0, also follow the steps in the notes for 0.3.0. They use the old names:

- "Updates of packages cannot open SSH" is now "Package updates cannot open SSH".
- "Fleet's key for the setup is gone" is now "Fleet's setup key has been removed".
- **Bring it to the machine** is now **Apply to the machine**.

If you send the heartbeat less often than every minute, make sure that the grace time at the external service is longer than the interval. A single failed check of the web app now skips a signal, which could otherwise cause a false alert.

If you filter or forward Fleet's notifications by their text, check your rules, because titles and messages have changed.

## Going back to 0.3.0

**Settings > Updates** offers **Go back to** 0.3.0 for 7 days. This version changes the database, so the one from before the update is restored, and everything you changed in
Fleet since then is lost. Fleet first saves the current database as `before-go-back-<time>.sqlite`. Wait 3 minutes and reload the page before you change anything.
Changes on your machines stay. Do not use `install.sh --allow-downgrade` for this: 0.3.0 cannot read the new database.

Machine setup: changed
