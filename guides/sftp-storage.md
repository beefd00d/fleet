---
title: SFTP storage
version: 1.1.0
created: 2026-12-31 21:18 CST
modified: 2026-12-31 23:42 CST
tested:
tested_versions:
---

**Your part:** get a login from the provider, compare one fingerprint, and choose the folders that your backups go to. Fleet then watches the storage. It only looks, and never changes or deletes a file there.

This is for a storage box or a backup account that offers only an SFTP login.

## Steps

1. **You:** if the provider allows extra logins, create one for Fleet that can only read. Then nobody who gets into Fleet can delete your backups.
2. **You:** in Fleet, choose **Add a machine**, and under **What is it?** choose **SFTP storage**. Then confirm its location and price.
3. **You:** open the tab **Storage** of the new machine. Enter the host, the port, the user and the folder. A dot is the folder in which the login begins.
4. **You:** choose how Fleet logs in. With **Fleet's key**, add the public key that the page shows to the account at the provider first. Otherwise enter the password.
5. **Fleet:** asks the storage for its fingerprint, without logging in.
6. **You:** compare it with the one in the provider's panel or help pages, and choose **Confirm the fingerprint**. If the provider shows none, ask its support.
7. **Fleet:** logs in, lists the folder, and shows how full the storage is and how fast it answers.
8. **You:** only if the page asks for the **Size of the storage in GB**, enter it from your plan. It does so when Fleet has asked and the server does not say it, which can take a minute. Fleet then adds up the files once a day.
9. **You:** under **Watched folders**, choose each folder that gets backups, and how often a new file should come.

A new file shows that something was saved, not that it works. Restore a backup from time to time to be sure.

## What Fleet tells you

| What happens | When you hear of it |
|---|---|
| The storage refuses the login | At once |
| Its fingerprint changed | At once |
| The login works, but the folder cannot be read | At once |
| It is 85% full, or what you set as the limit for disks | In the daily summary |
| No new file came for one and a half times as long as you expect | In the daily summary |
| It does not answer for a day | In the daily summary |

For a restic repository Fleet looks only at its folder `snapshots`, which gets one file for each backup.

## If something goes wrong

- **The login was refused:** Fleet does not try again by itself, because many providers lock an account after a few refused logins. Check the user and the password or key at the provider, then choose **Test again** on the tab **Storage**.
- **The login works, but the storage starts no SFTP:** the password may have expired, or this user may not use SFTP. Set a new password at the provider, or switch SFTP on for this user there. Then choose **Test again**.
- **The fingerprint changed:** Fleet sent neither the password nor the key. Ask the provider whether the server was replaced. If it was, choose **Read the fingerprint again**, compare it, and confirm it. If not, somebody may be between you and the storage, so stop your backups to it too until you know.
- **New backups come, but Fleet says that none do:** some programs keep the old time of each file that they copy. Watch a folder in which something is written new with each backup, such as the one with its logs.
- **The size is far too large:** some providers report the whole disk of their server and not your share of it.
