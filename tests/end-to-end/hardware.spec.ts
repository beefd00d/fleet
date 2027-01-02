import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { saveResults } from '../../src/server/checks/saveResults';
import { readSubject } from '../../src/server/checks/subject';
import type { Database } from '../../src/server/database/connection';
import { location, machine, role } from '../../src/server/database/schema';
import { saveHardware } from '../../src/server/hardware/hardwareSnapshot';
import { parseWorkerSettings } from '../../src/server/settings';
import { hardwareCheckKeys, parseAudit } from '../../src/shared';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  expectReadableText,
  openPage,
  takeScreenshot,
  test,
} from './helpers';

const settings = parseWorkerSettings({ NODE_ENV: 'test', FLEET_DATA_DIRECTORY: '/nowhere', FLEET_ADMIN_USER: 'alex' });
const ids = {
  atlas: '00000000-0000-4000-8000-000000000001',
  cobalt: '00000000-0000-4000-8000-000000000002',
  granite: '00000000-0000-4000-8000-000000000003',
} as const;
type Name = keyof typeof ids;
const openHardware = (page: Page, address: string, name: Name) =>
  openPage(page, `${address}/machines/${ids[name]}?tab=hardware`);
const dayMilliseconds = 24 * 60 * 60 * 1000;
const kernelKeys = hardwareCheckKeys.filter(
  (key) => !['hardware_disks', 'hardware_disk_tests', 'hardware_raid', 'hardware_scrubs'].includes(key),
);

/** `atlas` has failing disks, `cobalt` is the central machine with the same ones, and `granite` is a virtual machine with damage. */
function prepare(database: Database) {
  const primaryRoleId = database.select().from(role).where(eq(role.code, 'app')).get()?.id;
  const place = database.update(location).set({ inUse: true }).where(eq(location.unlocode, 'US NYC')).returning().get();
  const recordings = [
    ['atlas', 'made-up-failing-hardware'],
    ['cobalt', 'made-up-failing-hardware'],
    ['granite', 'hardware-damaged'],
  ] as const;
  for (const [index, [name, recording]] of recordings.entries()) {
    const target = database
      .insert(machine)
      .values({
        id: ids[name],
        name,
        kind: name === 'granite' ? 'vps' : 'dedicated',
        lifecycle: 'active',
        manageLevel: 'manage',
        isCentral: name === 'cobalt',
        hosting: 'provider',
        primaryRoleId,
        locationId: place.id,
        sequence: index + 1,
        identifier: `app0${index + 1}.nyc`,
      })
      .returning()
      .get();
    const audit = parseAudit(JSON.parse(readFileSync(`tests/recorded/fleetAudit/${recording}.json`, 'utf8')));
    if (!audit) throw new Error('The recording has another form');
    const sections = [
      { section: 'kernel', keys: kernelKeys },
      { section: 'health', keys: hardwareCheckKeys.filter((key) => !kernelKeys.includes(key)) },
    ] as const;
    for (const now of [new Date(Date.now() - dayMilliseconds), new Date()]) {
      for (const { section, keys } of sections) {
        database.transaction((transaction) => {
          const saved = saveHardware(transaction, target, section, { audit, now });
          const outside = { answers: [], problems: [], notChecked: [] };
          const subject = readSubject(transaction, settings, { machine: target, outside, now, ...saved });
          saveResults(transaction, subject, { keys });
        });
      }
    }
  }
}

test('the tab Hardware shows failing disks with a message for the provider', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare });
  await openHardware(page, address, 'atlas');
  await expect(page.getByRole('tab', { name: 'Hardware' })).toHaveAttribute('aria-selected', 'true');

  const attention = page.getByRole('region', { name: 'Needs attention' });
  await expect(attention).toContainText('sda is failing');
  await expect(attention).toContainText('Check your backup before you do anything else');
  await expect(attention.getByRole('listitem').first()).toContainText('Critical');
  const message = page.getByRole('region', { name: 'Message for the provider' });
  await expect(message).toContainText('serial number EXAMPLE-SATA-0001');
  const disks = page.getByRole('region', { name: 'Disks' });
  await expect(disks).toContainText('Self-test (Short offline) failed after 35,010 hours of operation');
  await expect(disks).toContainText('Fleet did not wake it');
  await disks.getByText('The last 30 days').first().click();
  await expect(disks.getByText('Replaced sectors 1,288').first()).toBeVisible();
  await expect(page.getByRole('region', { name: 'What Fleet cannot check here' })).toContainText('ext4 and XFS');
  await expect(page.getByText(/hardware (is managed by|belongs to)/i)).toHaveCount(0);
  await expect(page.getByText('Test the disks yourself')).toHaveCount(0);
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'hardware');

  await attention.getByRole('button', { name: 'What to do when hardware fails' }).click();
  await expect(page.getByRole('dialog')).toContainText('First, the backup');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(page.getByText('Fleet is reading the hardware')).toBeVisible();
});

test('a virtual machine says who manages its hardware, and the central machine has commands', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet({ prepare });
  await openHardware(page, address, 'granite');
  await expect(page.getByText('The hardware is managed by the provider')).toBeVisible();
  const attention = page.getByRole('region', { name: 'Needs attention' });
  await expect(attention).toContainText('/mnt/ro became read-only');
  await expect(attention).toContainText('md0 (raid5) is not complete');
  await expect(attention).toContainText('Errors on /mnt/ext');
  await expect(page.getByRole('region', { name: 'Disks' })).toHaveCount(0);
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'hardware-virtual');

  await openHardware(page, address, 'cobalt');
  const tests = page.getByRole('region', { name: 'Test the disks yourself' });
  await expect(tests).toContainText('sudo smartctl -t short /dev/sdb');
  await expect(tests).not.toContainText('/dev/sda');
});
