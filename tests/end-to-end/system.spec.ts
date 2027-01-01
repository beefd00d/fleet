import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { location, machine, role } from '../../src/server/database/schema';
import { applyDetection } from '../../src/server/detection/applyDetection';
import { addDays } from '../../src/server/systemDetails/dayBounds';
import { createFullAudit, setAnswer, valueOf, type RecordedAudit } from '../systemAudit';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  expectReadableText,
  openPage,
  takeScreenshot,
  test,
} from './helpers';

const day = 86_400_000;
const hostileName = '<img src=x onerror=alert(1)>';

function save(database: Database, machineId: string, audit: RecordedAudit, daysAgo: number) {
  const result = applyDetection(database, { machineId, audit, seenAt: new Date(Date.now() - daysAgo * day) });
  if (!result.ok) throw new Error(result.problem);
}

function addPackages(audit: RecordedAudit) {
  const packages = Array.from({ length: 120 }, (_, number) => ({
    name: `library-${number}`,
    version: '1.0',
    architecture: 'amd64',
    source: 'Ubuntu',
  }));
  valueOf<unknown[]>(audit, 'software.packages').push(...packages);
}

/** Two machines, of which `atlas` has a new user, a new rule and another OpenSSL since two days ago. */
function addMachines(database: Database) {
  const place = database.update(location).set({ inUse: true }).where(eq(location.unlocode, 'US NYC')).returning().get();
  const applications = database.select().from(role).where(eq(role.code, 'app')).get();
  const [atlas, copper, bare] = ['atlas', 'copper', 'bare'].map(
    (name, index) =>
      database
        .insert(machine)
        .values({
          name,
          kind: 'vps',
          lifecycle: 'active',
          primaryRoleId: applications?.id,
          locationId: place.id,
          sequence: index + 1,
          identifier: `app0${index + 1}.nyc`,
        })
        .returning()
        .get().id,
  );
  if (!atlas || !copper || !bare) throw new Error('The machines were not added');
  const before = createFullAudit();
  addPackages(before);
  save(database, copper, before, 5);
  save(database, atlas, before, 5);
  const after = createFullAudit();
  addPackages(after);
  const [openssl] = valueOf<{ version: string }[]>(after, 'software.packages');
  if (openssl) openssl.version = '3.0.13-0ubuntu3.6';
  const [root] = valueOf<object[]>(after, 'accounts.login_users');
  valueOf<unknown[]>(after, 'accounts.login_users').push(
    { ...root, name: hostileName, user_id: 1001 },
    { ...root, name: 'x'.repeat(5000), user_id: 1002 },
  );
  const { rules } = valueOf<{ rules: object[] }>(after, 'firewall.ufw_rules');
  rules.push({ ...rules[1], to_port: '8443', comment: '' });
  save(database, atlas, after, 2);
  setAnswer(after, 'software.packages', { status: 'unknown', reason: 'timed out' });
  save(database, atlas, after, 0);
}

test('shows the system details, what changed, and which machines have a package', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addMachines });
  await openPage(page, address);
  await page.getByRole('link', { name: 'atlas', exact: true }).locator('visible=true').click();
  await page.getByRole('tab', { name: 'System' }).click();

  const changes = page.getByRole('list', { name: 'Changes' }).getByRole('listitem');
  await expect(changes).toHaveCount(4);
  await expect(changes.filter({ hasText: 'allow in to port 8443' })).toContainText(/New.*Rules of UFW, seen/);
  await expect(changes.filter({ hasText: 'openssl' })).toContainText('3.0.13-0ubuntu3.5 → 3.0.13-0ubuntu3.6');
  // What a machine says is only text.
  await expect(changes.filter({ hasText: hostileName })).toBeVisible();
  const today = await page.getByLabel('To', { exact: true }).inputValue();
  await page.getByLabel('From', { exact: true }).fill(today);
  await expect(page.getByText('Nothing changed in this period')).toBeVisible();
  await page.getByLabel('To', { exact: true }).fill('2026-01-01');
  await expect(page.getByText('The first day must not be after the last day')).toBeVisible();
  await page.getByLabel('From', { exact: true }).fill('2026-01-01');
  await page.getByLabel('To', { exact: true }).fill(today);
  await expect(page.getByText('Changes before')).toBeVisible();
  await expect(changes).toHaveCount(4);

  const search = page.getByRole('searchbox', { name: 'Such as openssl 3.0.13' });
  await search.fill('OpenSSL 3.0.13');
  const results = page.getByRole('list', { name: 'Results' }).getByRole('listitem');
  await expect(results).toHaveCount(2);
  await expect(results.filter({ hasText: '0ubuntu3.5' })).toContainText('1 machine:copper');
  await search.fill('nothing like this');
  await expect(page.getByText('No results on any machine')).toBeVisible();
  await search.fill('library-7');
  await expect(results.first()).toContainText('2 machines');

  const details = page.getByRole('region', { name: 'Details' });
  for (const title of ['System', 'Accounts', 'Software', 'Containers']) {
    await details.getByRole('button', { name: new RegExp(`${title} Read`) }).click();
  }
  await expect(details.getByText('Security updates until')).toBeVisible();
  await expect(details.getByText('NGINX_VERSION')).toBeVisible();
  await expect(details.getByText(/Packages could not be read since .*timed out/)).toBeVisible();
  const packages = details.getByRole('region', { name: /^Packages/ });
  await expect(packages.getByRole('listitem').filter({ hasText: 'Version:' })).toHaveCount(50);
  await packages.getByRole('searchbox').fill('library-119');
  await expect(packages.getByRole('listitem').filter({ hasText: 'Version:' })).toHaveCount(1);
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'machine-system');

  // As it was before the change. Counted from the day of Fleet, because in UTC it can already be the next one. The end of
  // this day is between the two readings at every hour, also when the clocks change.
  await details.getByLabel('As it was on').fill(addDays(today, -4));
  await expect(details.getByText(hostileName)).toHaveCount(0);
  // Each of the four open sections shows the older reading, and not that there was none.
  await expect(details.getByText(/^As it was on .+\.$/)).toHaveCount(4);
  await details.getByRole('button', { name: 'Show the current state' }).click();
  await expect(details.getByText(hostileName)).toBeVisible();

  await page.reload({ waitUntil: 'networkidle' });
  await expect(changes).toHaveCount(4);
});

test('says so when nothing was read yet', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addMachines });
  await openPage(page, address);
  await page.getByRole('link', { name: 'bare', exact: true }).locator('visible=true').click();
  await page.getByRole('tab', { name: 'System' }).click();
  await expect(page.getByText('Fleet reads them with the next full check')).toBeVisible();
  await expect(page.getByText('Nothing changed in this period')).toBeVisible();
});
