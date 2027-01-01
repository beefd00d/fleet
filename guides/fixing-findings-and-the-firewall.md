---
title: Fixing findings and changing the firewall
version: 1.3.2
created: 2026-12-31 13:32 CST
modified: 2026-12-31 22:22 CST
tested:
tested_versions:
---

**Your part:** read what would change, and press one button. Fleet proves that it can still log in, and the machine takes the change back by itself when it cannot.

## Fix a finding

1. **You:** open the page of the machine, choose **Checks**, and press **Fix it** at the finding.
2. **Fleet:** asks the machine what would change, and lists it. Nothing is changed yet.
3. **You:** read the list. When it is what you want, press **Make this change**. When the finding is something you did yourself, close the window, press **This is expected** instead, and say why. Fleet wants a reason.
4. **Fleet:** opens the page of the job. It logs in twice, looks once more whether the machine would still do the same, makes the change, logs in again over Tailscale, and only then confirms it. A check follows, and the finding is gone.

Fleet deletes no user, no key file and no container. It locks the user, takes the key out of the file, and stops the container.

For some findings **Fix it** changes nothing by itself. It opens the tab that has the button for it, such as **Updates**, or the window names the button that you have to press, such as **Close public SSH**.

For others Fleet shows commands instead. It says why, such as that the machine is the one Fleet runs on, or that you or Fleet log in with the key.

## Change a rule of the firewall

1. **You:** open the page of the machine and choose **Firewall**. Press **Add a rule**, **Edit** at one that you made in Fleet, or **Remove**, which also works for one that somebody else made. The rules of Fleet itself belong to the setup, and stay.
2. **Fleet:** shows the exact rules that come and go.
3. **You:** press **Make this change**.

Fleet refuses a change after which SSH would be open to the internet on a machine where you closed it, or after which Fleet or your tailnet could not get in. That also counts for removing a rule: one that drops port 5822 can be all that stands between the internet and a wide rule behind it. Fleet names that wide rule. Remove it first, and then the other one.

On the machine that Fleet runs on, Fleet changes nothing. After the same check you get commands to run there yourself, or the reason why not. They go by what the machine said last, so Fleet shows them only when it looked at itself in the last 10 minutes. Run this on it and press **Check now** first, and again after each change of a rule:

```sh On the central machine
sudo systemctl start fleet-audit
```

## While a change waits for its confirmation

- **Up to 5 minutes, or 15 for the settings of SSH:** the machine puts everything back unless Fleet confirms. This also works when the disk of the machine is full.
- **Your own changes:** do not change UFW or SSH on the machine by hand during that time. When the machine goes back, it restores the whole settings from before, and what you changed meanwhile is lost.

## If something goes wrong

- **The job failed:** its page says what the machine did. When it says that the settings from before the change are back, the change is gone. When it also says that SSH can still be open, do what it says first. Look at the reason, and start again from the finding.
- **The machine has changed since the preview:** Fleet changed nothing. Start again and read the new list.
- **An undo is still armed:** wait. The machine tries again by itself, and the page of the job says what keeps it from working.
- **SSH was open, and is silent now:** the last look from outside got no answer. Fleet calls it closed only after a check that also logs in. Press **Check now**. The same goes for a connection that was refused.
- **Nobody gets in any more:** read [Locked out](locked-out.md).
