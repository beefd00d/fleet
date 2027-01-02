---
title: Moving a service to another machine
version: 1.7.0
created: 2026-12-30 22:18 CST
modified: 2027-01-01 16:27 CST
tested:
tested_versions:
---

**Your part:** set up the service on the new machine, copy its data, and press one button. Fleet changes DNS, waits until public DNS shows the change, and tests the site.

Changing where a name points moves your visitors, not your data. Move the service first.

## Before you start

- **The domain:** it must be on the **Domains** page, on the **Domains** tab, with **Managed** turned on. If the name shows **Manage in Fleet**, Fleet does not change it yet. Press that first.
- **The new machine:** its firewall lets visitors in only if its role is **Applications** or **Proxy**.
- **The certificate for HTTPS:** Fleet does not copy it to the new machine yet. If the new machine creates its own after the change, visitors may see a certificate error for a few minutes.

## Move it

1. **You:** in Dokploy, deploy the same service on the new machine, with the same domain name.
2. **You:** copy its data. For a service that changes data, such as one with a database, stop the old one first, then make the final copy. Your downtime starts here.
3. **You:** in Fleet, open **Domains** and press **Edit** next to the name on the **Names** tab. Under **Machine that runs the service**, choose the new machine. Press **Check the service**.
4. **Fleet:** requests the site from the new machine by its name before anything changes in DNS, and compares the response with what visitors get now. It also says whether the new machine is healthy, as on the dashboard, and whether the machine that visitors reach is, if that is a different one. It names everything it could not check. Fleet cannot check a service on the Fleet host, the machine that Fleet runs on: open the site there from another device.
5. **You:** read what it found and which records change, and press **Move**. If there is a warning, such as a machine that is down, the button says **Move anyway**. It says **Move without the check** if Fleet could not check the service.
6. **Fleet:** changes the records, waits until Porkbun's nameservers have them, then queries three public DNS servers until they agree, for at most 20 minutes in total, and tests the site. You can close the page in the meantime.
7. **You:** open the site and check that your data is there.
8. **You:** keep the service running on the old machine for at least an hour. Some visitors still reach it until their DNS entry expires. If you stopped it for the copy, a page that says so is enough.
9. **You:** after a few days without problems, remove the service from the old machine.

## If something goes wrong

- **"Both give the same response":** the old and the new machine respond in the same way, for example with 404. If you stopped the old service, this does not show anything. Check in Dokploy whether the service runs on the new machine and has the domain name.
- **The site does not work on the new machine:** press **Point back**, on the job's page or next to the name on the **Domains** page. Both records are restored together. Anything saved on the new machine in the meantime is not copied back.
- **The button is no longer there:** the name has been changed again, the old machine has lost its address, or the name did not point to a machine in Fleet before. Press **Edit** next to the name and choose the machine yourself.
- **"Test the site" failed:** the records have still been changed. Fix the service, then press **Run again** on the job's page. This only tests the site again.
- **Public DNS servers do not agree yet:** some of them keep the earlier response longer. Fleet tests the site anyway. Check again later.
- **You changed your mind while Fleet still changes the records, or while it was stopped:** press **Edit** next to the name and choose again. The last choice counts, and the earlier job then makes no further changes.
- **It works for you but not for others, or the other way around:** your computer or browser still has the earlier DNS response. Wait up to an hour, or try it on mobile data.
