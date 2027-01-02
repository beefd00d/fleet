---
title: SFTP storage
version: 1.2.0
created: 2026-12-31 21:18 CST
modified: 2027-01-01 16:27 CST
tested:
tested_versions:
---

**Your part:** get a login from the provider, compare one fingerprint, and choose the folders that your backups go to. Fleet then monitors the storage. It only reads, and never changes or deletes a file there.

This is for a storage box or a backup account that offers only an SFTP login.

## Steps

1. **You:** if the provider allows extra logins, create a read-only one for Fleet. Then no one who gains access to Fleet can delete your backups.
2. **You:** in Fleet, choose **Add a machine**, and under **What is it?** choose **SFTP storage**. Then confirm its location and price.
3. **You:** open the **Storage** tab of the new machine. Enter the host, the port, the user and the folder. A dot is the folder in which the login begins.
4. **You:** choose how Fleet logs in. With **Fleet's key**, add the public key that the page shows to the account at the provider first. Otherwise enter the password.
5. **Fleet:** reads the storage's fingerprint, without logging in.
6. **You:** compare it with the one in the provider's panel or help pages, and choose **Confirm the fingerprint**. If the provider shows none, ask its support.
7. **Fleet:** logs in, lists the folder, and shows how full the storage is and how fast it responds.
8. **You:** only if the page asks for the **Size of the storage in GB**, enter the size from your plan. The page asks if the server does not report its size, which can take a minute to find out. Fleet then adds up the files once a day.
9. **You:** under **Watched folders**, choose each folder that receives backups, and how often a new file should arrive.

A new file shows that something was saved, not that it works. Restore a backup from time to time to be sure.

## What Fleet tells you

| What happens | When Fleet tells you |
|---|---|
| The storage refuses the login | Immediately |
| Its fingerprint changed | Immediately |
| The login works, but the folder cannot be read | Immediately |
| It is 85% full, or has reached the limit you set for disks | In the daily summary |
| No new file has arrived for one and a half times as long as you expect | In the daily summary |
| It has not responded for a day | In the daily summary |

For a restic repository, Fleet checks only its `snapshots` folder, which gets one file per backup.

## If something goes wrong

- **The login was refused:** Fleet does not try again automatically, because many providers lock an account after a few refused logins. Check the user and the password or key at the provider, then choose **Test again** on the **Storage** tab.
- **The login works, but the storage does not start SFTP:** the password may have expired, or this user may not be allowed to use SFTP. Set a new password at the provider, or turn on SFTP for this user there. Then choose **Test again**.
- **The fingerprint changed:** Fleet sent neither the password nor the key. Ask the provider whether the server was replaced. If it was, choose **Read the fingerprint again**, compare it, and confirm it. If not, someone may be intercepting the connection to the storage, so stop your backups to it too until you know.
- **New backups arrive, but Fleet says that none do:** some programs keep the original time of each file they copy. Watch a folder in which each backup writes something new, such as the one with its logs.
- **The size is far too large:** some providers report the whole disk of their server instead of your share of it.
