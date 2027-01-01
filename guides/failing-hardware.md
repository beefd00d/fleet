---
title: When hardware fails
version: 1.0.3
created: 2026-12-31 21:32 CST
modified: 2027-01-01 01:13 CST
tested:
tested_versions:
---

**Your part:** make sure that you have a good backup, and then have the part replaced. Fleet finds the signs and never repairs anything, because a repair of a damaged disk can make it worse.

## First the backup

1. **You:** look at the last backup of the machine, and restore one file from it to another place. Do this before you restart the machine, run `fsck`, or replace anything.
2. **You:** when there is no good backup, copy the most important files away now. Start with the ones that you cannot get again.

## Then the hardware

1. **You:** open the page of the machine and choose **Hardware**. Under **Needs attention** each finding says what was seen and when.
2. **At a provider:** copy the text under **Message for the provider**, and send it in a ticket. It has the serial number of each disk, so that they replace the right one. Fleet sends it to nobody.
3. **At home:** compare the serial number on the page with the one on the label of the disk before you pull it out.
4. **You:** after the repair, press **Check now**. Findings about the log of the kernel stay until the last message is 7 days old. Press **This is expected** to end one earlier.

## What the findings mean

- **A disk became read-only:** the system stopped writing to protect the data. Programs on the machine fail from then on. A restart often makes it writable again, but the reason is still there.
- **A RAID array is not complete:** the data is still there. Another disk that fails can take it away, so replace the disk soon. While the array is being rebuilt, the finding stays and shows how far it is.
- **Something is gone:** Fleet saw a disk, an array or a pool before, and it is not there now. A disk that fails completely disappears like this. When you took it out yourself, press **This is expected**.
- **Errors on a filesystem:** the counter of ext4 goes back to zero only after `fsck`, and those of ZFS and Btrfs only when you clear them. Do that after the backup and the repair. Fleet tells you again about more errors only when their number gains a digit, such as from 9 to 10 or from 10 to 100, also after you pressed **This is expected**.
- **A disk is worn or has new errors:** it still works. Plan to replace it.
- **Restarted without Fleet:** somebody restarted it, or it lost power or crashed. Once is no reason to act.

## What Fleet cannot see

A virtual machine cannot see the disks, the memory and the sensors below it. Its page says "Hardware is managed by the provider", and Fleet watches only for signs, such as errors when it reads a disk. Ask the provider when you see one.

ext4 and XFS do not verify what is in a file. Only ZFS, Btrfs or a check of your backup finds a file that was damaged quietly.

## Self-tests of disks

A short test runs every week and a long one every month, one disk after the other. Fleet starts none while another test runs or while an array is being rebuilt, and none on a disk that says it is failing. The page shows the result after the next daily check.

On the machine that Fleet runs on, Fleet changes nothing. Its page shows the commands to start the tests yourself.

## If something goes wrong

- **The page says that a disk gave no answer:** the disk or its cable can be broken. When it answered before, that is a warning after a day. Look at the findings of the kernel on the same page.
- **The last look was left out, on the machine that Fleet runs on:** the page says why. When its `fleet-audit` is too old, that is the program that reads the hardware. Run the installer of Fleet there again, as [Updating Fleet](updating-fleet.md) says.
- **A check could not be read any more:** its findings stay. Look whether `smartmontools` is still installed on the machine.
- **Some messages of the kernel were not read:** the machine writes so many that Fleet cannot read them all, its journal deleted them first, or the journal is damaged. An error of a disk can be among them. Look with `journalctl -k` what writes them, and with `journalctl --verify` whether a file is damaged. A damaged journal can itself come from a failing disk.
- **A disk sleeps:** Fleet does not wake it, and shows what it knew before. To read it, use the disk, and then press **Check now**.
