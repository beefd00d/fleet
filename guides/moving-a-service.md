---
title: Moving a service to another machine
version: 1.6.0
created: 2026-12-30 22:18 CST
modified: 2026-12-31 16:45 CST
tested:
tested_versions:
---

**Your part:** set the service up on the new machine, copy its data, and press one button. Fleet changes DNS, waits until the world sees it and tests the site.

Changing where a name points moves your visitors, not your data. Move the service first.

## Before you start

- **The domain:** it is on the page **Domains**, on the tab **Domains**, and **Managed** is on there. The name says **Manage in Fleet** when Fleet does not change it yet. Press that first.
- **The new machine:** its firewall lets visitors in only when its role is **Applications** or **Proxy**.
- **The certificate for HTTPS:** Fleet does not deliver it to the new machine yet. When the new machine makes its own after the change, visitors can see a certificate error for a few minutes.

## Move it

1. **You:** in Dokploy, deploy the same service on the new machine, with the same domain name.
2. **You:** copy its data. For a service that changes data, such as one with a database, stop the old one first, then make the final copy. This is the start of your downtime.
3. **You:** in Fleet, open **Domains** and press **Edit** at the name, on the tab **Names**. Under **Machine that runs the service** pick the new machine. Press **Check the service**.
4. **Fleet:** asks the new machine for the site by its name, before anything changes in DNS, and compares the answer with the one that visitors get now. It also says whether the new machine is healthy, as on the dashboard, and the one that visitors reach when that is another, and what it could not check. On the machine that Fleet runs on it cannot check the service: open the site there from another device.
5. **You:** read what it found and which records change, and press **Move**. With a warning, such as a machine that is down, the button says **Move anyway**. It says **Move without the check** when Fleet could not look at the service.
6. **Fleet:** changes the records, waits until Porkbun's nameservers have them, then asks three public DNS servers until they agree, for at most 20 minutes in all, and tests the site. You can close the page meanwhile.
7. **You:** open the site and check that your data is there.
8. **You:** keep the service running on the old machine for at least an hour. Some visitors reach it until their DNS expires. If you stopped it for the copy, a page that says so is enough.
9. **You:** after a few days without problems, remove the service from the old machine.

## If something goes wrong

- **"Both give the same answer":** the old and the new machine answer alike, such as with 404. When you stopped the old service, that says nothing. Look in Dokploy whether the service runs on the new machine and has the domain name.
- **The site does not work on the new machine:** press **Point back**, on the page of the job or at the name on the page **Domains**. Both records go back at once. Anything saved on the new machine in the meantime is not copied back.
- **There is no such button any more:** the name was changed again since, the old machine has lost its address, or the name did not point at a machine in Fleet before. Press **Edit** at the name and pick the machine yourself.
- **"Test the site" failed:** the records are changed all the same. Correct the service, then press **Run again** on the page of the job. It only tests the site again.
- **Public DNS servers do not agree yet:** some of them keep the earlier answer longer. Fleet tests the site anyway. Look again later.
- **You changed your mind while Fleet still changes the records, or while it was stopped:** press **Edit** at the name and choose again. The last choice counts, and the earlier job then changes nothing more.
- **It works for you and not for others, or the other way round:** your computer or browser still has the earlier answer. Wait up to an hour, or try it on mobile data.
