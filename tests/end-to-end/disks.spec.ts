import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { location, machine, role } from '../../src/server/database/schema';
import { applyDetection } from '../../src/server/detection/applyDetection';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  takeScreenshot,
  test,
} from './helpers';

/** Machines by the recorded answer that they gave. */
const recordedMachines = {
  mirror: 'disks-zfs-mirror',
  array: 'disks-raid1-missing-disk',
  copies: 'disks-btrfs-two-disks',
  plain: 'disks-no-model',
  older: 'debian-13',
};

function addMachine(database: Database, name: string, sequence: number) {
  const place = database.update(location).set({ inUse: true }).where(eq(location.unlocode, 'US NYC')).returning().get();
  const applications = database.select().from(role).where(eq(role.code, 'app')).get();
  return database
    .insert(machine)
    .values({
      name,
      kind: 'dedicated',
      lifecycle: 'active',
      primaryRoleId: applications?.id,
      locationId: place.id,
      sequence,
      identifier: `app0${sequence}.nyc`,
    })
    .returning()
    .get();
}

function addRecordedMachines(database: Database) {
  Object.entries(recordedMachines).forEach(([name, recorded], index) => {
    const { id: machineId } = addMachine(database, name, index + 1);
    const audit: unknown = JSON.parse(readFileSync(`tests/recorded/fleetAudit/${recorded}.json`, 'utf8'));
    const result = applyDetection(database, { machineId, audit });
    if (!result.ok) throw new Error(result.problem);
  });
}

async function openDisks(page: Page, address: string, name: keyof typeof recordedMachines) {
  await openPage(page, address);
  await page.getByRole('link', { name, exact: true }).locator('visible=true').click();
  await page.getByRole('link', { name: /^\d disks?$/ }).click();
  await expect(page.getByRole('tab', { name: 'Disks' })).toHaveAttribute('aria-selected', 'true');
}

test('shows disks, what is on them and what they are part of', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addRecordedMachines });
  const list = (name: string) => page.getByRole('region', { name, exact: true }).locator('> ul > li');
  const checkLayout = async (picture: string) => {
    await expectNoSidewaysScrolling(page);
    await expectCardsToHoldTheirContent(page);
    await takeScreenshot(page, picture);
  };

  await openDisks(page, address, 'mirror');
  await expect(list('Disks')).toHaveCount(3);
  const first = list('Disks').first();
  await expect(first).toContainText(/nvme0n1.*932 GB.*NVMe SSD.*System disk/);
  await expect(first).toContainText('EXAMPLE-NVME-0001');
  await expect(first).toContainText('Part of ZFS pool rpool, with nvme1n1');
  const groups = list('Arrays, pools and volume groups');
  await expect(groups.first()).toContainText(/ZFS pool rpool.*Mirror/);
  await expect(groups.first().getByRole('progressbar')).toHaveAttribute('aria-valuenow', '24');
  await expect(groups.last().getByRole('listitem').filter({ hasText: 'old-files' })).toContainText('Read-only');
  await checkLayout('machine-disks-mirror');

  // The tab is in the address, so it is still open after a reload.
  await page.reload({ waitUntil: 'networkidle' });
  await expect(first).toBeVisible();

  await openDisks(page, address, 'array');
  await expect(groups.first()).toContainText('1 of 2 members working');
  await checkLayout('machine-disks-array');
  await openDisks(page, address, 'copies');
  await expect(groups).toHaveCount(1);
  await checkLayout('machine-disks-copies');
  await openDisks(page, address, 'plain');
  await expect(list('Disks').last()).toContainText('No partitions or filesystem found');
  await expect(page.getByText('Serial number')).toHaveCount(0);
  await openDisks(page, address, 'older');
  await expect(page.getByText('Reading them needs the current version of fleet-audit')).toBeVisible();
  await expect(list('Filesystems')).toHaveCount(2);
  await checkLayout('machine-disks-older');
});

test('says so when nothing was detected', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: (database) => void addMachine(database, 'empty', 1) });
  await openPage(page, address);
  await page.getByRole('link', { name: 'empty', exact: true }).locator('visible=true').click();
  await page.getByRole('tab', { name: 'Disks' }).click();
  await expect(page.getByRole('tabpanel', { name: 'Disks' }).getByText('Not detected yet')).toBeVisible();
  await expect(page).toHaveURL(/tab=disks/);
});
