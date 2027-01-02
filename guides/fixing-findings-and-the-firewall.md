---
title: Fixing findings and changing the firewall
version: 1.4.0
created: 2026-12-31 13:32 CST
modified: 2027-01-01 16:38 CST
tested:
tested_versions:
---

**Your part:** read what would change, and press one button. Fleet confirms that it can still log in. If it cannot, the machine undoes the change automatically.

## Fix a finding

1. **You:** open the machine's page, choose **Checks**, and press **Fix it** next to the finding.
2. **Fleet:** checks on the machine what would change, and lists it. Nothing is changed yet.
3. **You:** read the list. If it is what you want, press **Make this change**. If the finding is something you did yourself, close the window, press **This is expected** instead, and enter a reason. Fleet requires one.
4. **Fleet:** opens the job's page. It logs in twice, checks again that the machine would still do the same, makes the change, logs in again over Tailscale, and only then confirms it. A check follows, and the finding is gone.

Fleet does not delete users, key files or containers. It locks the user, removes the key from the file, and stops the container.

For some findings, **Fix it** does not change anything itself. It opens the tab with the right button, such as **Updates**, or the window names the button to press, such as **Close public SSH**.

For others, Fleet shows commands instead. It says why, for example that the machine is the Fleet host (the machine that Fleet runs on), or that you or Fleet log in with the key.

## Change a firewall rule

1. **You:** open the machine's page and choose **Firewall**. Press **Add a rule**, **Edit** next to a rule that you made in Fleet, or **Remove**, which also works for rules made outside Fleet. Fleet's own rules belong to the setup, and stay.
2. **Fleet:** shows exactly which rules are added and removed.
3. **You:** press **Make this change**.

Fleet refuses a change after which SSH would be open to the internet on a machine where you closed it, or after which Fleet or your tailnet could not get in. This also applies to removing a rule: a rule that drops port 5822 may be all that protects the port from a broader rule after it. Fleet names that broader rule. Remove it first, and then the other one.

Fleet changes nothing on the Fleet host. After the same check, you get commands to run there yourself, or the reason why not. They are based on the last check of the machine, so Fleet shows them only if that check is less than 10 minutes old. First run this on the machine and press **Check now**, and do so again after each rule change:

```sh On the Fleet host
sudo systemctl start fleet-audit
```

## While a change waits for its confirmation

- **Up to 5 minutes, or 15 for the settings of SSH:** the machine restores everything unless Fleet confirms the change. This also works when the machine's disk is full.
- **Your own changes:** do not change UFW or SSH on the machine manually during that time. If the machine undoes the change, it restores all the earlier settings, and anything you changed in the meantime is lost.

## If something goes wrong

- **The job failed:** its page says what the machine did. If it says that the earlier settings are restored, the change is undone. If it also says that SSH may still be open, do what it says first. Check the reason, and start again from the finding.
- **The machine has changed since the preview:** Fleet changed nothing. Start again and read the new list.
- **An undo is still armed:** wait. The machine tries again automatically, and the job's page says what prevents it from working.
- **SSH was open, and no longer responds:** the last check from outside got no response. Fleet reports SSH as closed only after a check that also logs in. Press **Check now**. The same applies to a connection that was refused.
- **No one can log in any longer:** read [Locked out](locked-out.md).
