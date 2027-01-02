## What changed

- **Settings > General is new.** It has the timezone, which was in **Settings > Schedules**, the number of machines and jobs that Fleet works on at once, which was in **Settings > Diagnostics**, and the reserved names.
- **Getting started replaces Settings > Setup.** This panel on the dashboard lists what is not set up yet: the Fleet host, reserved names, Tailscale, Porkbun and the heartbeat. Each line links to the page where you set it up, and **Skip** hides it.
  Anything you set up or skipped before stays that way. The panel disappears when nothing is left. It returns if a heartbeat signal fails, if a test of Tailscale or Porkbun in **Settings > Integrations** finds a problem, or if Fleet can no longer read
  saved credentials. An item that you skipped stays hidden until you save its credentials again.
- **The heartbeat now also covers the web app.** Fleet sends the signal only while its web app responds, so the external service also alerts you if only the web app is down. While the problem lasts, **Settings > Integrations** shows why no signal was sent, if the page still opens.
  The heartbeat does not detect that Fleet works but cannot be reached, for example because Tailscale on the Fleet host is down.
- **Fix it and This is expected have the same limits on the server as on the page.** Until now, some limits only hid the button. Fleet now refuses to fix a finding that it cannot fix, or to accept one on a machine that it does not check, and says why. This also
  applies to **Run again**. A fix that was interrupted can still be run again.
- **Benchmarks look like the rest of Fleet.** **Settings > Benchmarks** shows the locations of the network test as a list with **Edit** and **Remove**. On a machine's Benchmarks tab, the switches are now behind **Change** and take effect only after you press **Save**.
- **The texts in the web app are reworded** in plain, consistent English, including notifications and guides. The terminal messages of `install.sh` and `fleet` are unchanged. The machine that Fleet runs on is now called the **Fleet host**. Some checks and buttons have new names. For example, **Bring it to the machine** is now
  **Apply to the machine**.

## To do by hand

Nothing is required after the update from 0.3.0. If you update from 0.2.0, also follow the steps in the notes for 0.3.0. They use the old names:

- "Updates of packages cannot open SSH" is now "Package updates cannot open SSH".
- "Fleet's key for the setup is gone" is now "Fleet's setup key has been removed".
- **Bring it to the machine** is now **Apply to the machine**.

If you send the heartbeat less often than every minute, make sure that the grace time at the external service is longer than the interval. A single failed check of the web app now skips a signal, which could otherwise cause a false alert.

If you filter or forward Fleet's notifications by their text, check your rules, because titles and messages have changed.

Machine setup: unchanged
