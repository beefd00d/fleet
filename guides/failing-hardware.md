---
title: When hardware fails
version: 1.1.0
created: 2026-12-31 21:32 CST
modified: 2027-01-01 16:38 CST
tested:
tested_versions:
---

**Your part:** make sure that you have a good backup, and then have the part replaced. Fleet finds the signs and never repairs anything, because repairing a damaged disk can make it worse.

## First, the backup

1. **You:** check the last backup of the machine, and restore one file from it to another place. Do this before you restart the machine, run `fsck`, or replace anything.
2. **You:** if there is no good backup, copy the most important files elsewhere now. Start with the ones you cannot replace.

## Then, the hardware

1. **You:** open the machine's page and choose **Hardware**. Under **Needs attention**, each finding says what was seen and when.
2. **At a provider:** copy the text under **Message for the provider**, and send it in a ticket. It contains the serial number of each disk, so that they replace the right one. Fleet does not send it to anyone.
3. **At home:** compare the serial number on the page with the one on the label of the disk before you pull it out.
4. **You:** after the repair, press **Check now**. Findings from the kernel log stay until the last message is 7 days old. Press **This is expected** to end one earlier.

## What the findings mean

- **A disk became read-only:** the system stopped writing to protect the data. Programs on the machine fail from then on. A restart often makes the disk writable again, but the cause is still there.
- **A RAID array is not complete:** the data is still there. If another disk fails, the data can be lost, so replace the disk soon. While the array is being rebuilt, the finding stays and shows the progress.
- **Something is missing:** Fleet saw a disk, an array or a pool before, and it is not there now. A disk that fails completely disappears like this. If you removed it yourself, press **This is expected**.
- **Errors on a filesystem:** the ext4 counter returns to zero only after `fsck`, and those of ZFS and Btrfs only when you clear them. Do that after the backup and the repair. Fleet alerts you again about more errors only when their number gains a digit, such as from 9 to 10 or from 10 to 100, even after you pressed **This is expected**.
- **A disk is worn or has new errors:** it still works. Plan to replace it.
- **Restarted without Fleet:** someone restarted it, or it lost power or crashed. A single restart is no reason to act.

## What Fleet cannot see

A virtual machine cannot see the physical disks, memory and sensors. Its page says "The hardware is managed by the provider", and Fleet watches only for signs, such as errors when a disk is read. Ask the provider if you see one.

ext4 and XFS do not verify the contents of a file. Only ZFS, Btrfs or a check of your backup finds a file that was silently damaged.

## Self-tests of disks

A short test runs every week and a long one every month, one disk at a time. Fleet does not start a test while another one is running or an array is being rebuilt, or on a disk that reports that it is failing. The page shows the result after the next daily check.

Fleet changes nothing on the Fleet host, the machine that Fleet runs on. Its page shows the commands to start the tests yourself.

## If something goes wrong

- **The page says that a disk does not respond:** the disk or its cable may be broken. If it responded before, this becomes a warning after a day. Check the kernel findings on the same page.
- **The last check was skipped on the Fleet host:** the page says why. One reason is that `fleet-audit`, the program that reads the hardware, is too old. Run the installer for the Fleet host again, as described in [Updating Fleet](updating-fleet.md).
- **A check can no longer be read:** its findings stay. Check whether `smartmontools` is still installed on the machine.
- **Some messages of the kernel were not read:** the machine writes so many that Fleet cannot read them all, its journal deleted them first, or the journal is damaged. A disk error may be among them. Use `journalctl -k` to see what writes them, and `journalctl --verify` to see whether a file is damaged. A damaged journal can itself be caused by a failing disk.
- **A disk is asleep:** Fleet does not wake it, and shows the earlier values. To read it, use the disk, and then press **Check now**.
