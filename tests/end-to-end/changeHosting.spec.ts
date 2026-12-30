import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { job, location, machine, machineAddress, role } from '../../src/server/database/schema';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  pick,
  takeScreenshot,
  test,
} from './helpers';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
/** The label with its value, as the page of a machine shows them. */
const detail = (page: Page, label: string) =>
  page.locator('.ant-descriptions-item-container').filter({ has: page.getByText(label, { exact: true }) });

/** `copper` is at home and was entered as rented. `amber` was too, and a job has already worked on it. */
function addMachines(database: Database) {
  const [applications] = database.select().from(role).where(eq(role.code, 'app')).all();
  const [newYork] = database.select().from(location).where(eq(location.unlocode, 'US NYC')).all();
  const shared = {
    kind: 'vps',
    lifecycle: 'draft',
    primaryRoleId: applications?.id,
    locationId: newYork?.id,
    detectedLocation: 'Newark, US',
  } as const;
  const [copper, amber] = database
    .insert(machine)
    .values([
      { ...shared, name: 'copper', identifier: 'app01.nyc', sequence: 1 },
      { ...shared, name: 'amber', identifier: 'app02.nyc', sequence: 2 },
    ])
    .returning()
    .all();
  if (!copper || !amber) throw new Error('The machines are missing');
  database.update(location).set({ inUse: true }).where(eq(location.unlocode, 'US NYC')).run();
  database
    .insert(machineAddress)
    .values({
      machineId: copper.id,
      address: '192.168.1.5',
      family: 'ipv4',
      scope: 'private',
      source: 'entered',
      isPrimary: true,
      firstSeenAt: new Date(),
    })
    .run();
  database.insert(job).values({ type: 'read_host_key', machineId: amber.id, status: 'failed' }).run();
}

async function openMachine(page: Page, address: string, name: string) {
  await openPage(page, address);
  await page.getByRole('link', { name, exact: true }).locator('visible=true').click();
  await expect(page.locator('.ant-page-header-heading')).toContainText(name);
}

test('corrects a machine at home that was entered as rented', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addMachines });
  await openMachine(page, address, 'copper');
  await expect(detail(page, 'Hosting')).toContainText('Rented');
  await button(page, 'Edit Hosting').click();
  const drawer = page.getByRole('dialog', { name: 'This machine is at home' });
  const place = drawer.getByRole('combobox', { name: 'Where is it?' });
  // A click waits until the drawer stands still, and the list then opens at its field.
  await place.click();
  await place.fill('Lond');
  await pick(page, 'London, LND, GB (lon)');
  await expect(drawer.getByText('Take the new one:')).toBeVisible();
  await expect(drawer.getByTestId('identifier')).toHaveText('app01.lon');
  await takeScreenshot(page, 'change-hosting');
  await drawer.getByRole('button', { name: 'Review changes' }).click();
  const question = page.getByRole('dialog', { name: 'Change copper?' });
  for (const text of [
    'Hosting',
    'Dedicated server',
    'app01.lon',
    'In your home network',
    'Newark, US',
    'None. It has only its name on your tailnet',
    'Left to your router',
    'Web ports 80 and 443',
  ]) {
    await expect(question.getByText(text, { exact: false }).first()).toBeVisible();
  }
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'change-hosting-question');
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect(question).toBeHidden();
  await drawer.getByRole('button', { name: 'Review changes' }).click();
  await question.getByRole('button', { name: 'Save' }).click();

  await expect(drawer).toBeHidden();
  await expect(detail(page, 'Hosting')).toContainText('At home');
  await expect(detail(page, 'Kind')).toContainText('Dedicated server');
  await expect(detail(page, 'Home gateway')).toBeVisible();
  await expect(detail(page, 'Detected from IP')).toHaveCount(0);
  await expect(page.locator('.ant-page-header-heading')).toContainText('app01.lon');
  await expectCardsToHoldTheirContent(page);

  // Back again needs what a rented server needs.
  await button(page, 'Edit Hosting').click();
  await page.getByRole('dialog', { name: 'This machine is not at home' }).getByText('Review changes').click();
  await question.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('First add its public address, under Addresses')).toBeVisible();
  await page
    .getByRole('dialog', { name: 'This machine is not at home' })
    .getByRole('button', { name: 'Close' })
    .click();
  await page.getByRole('tab', { name: 'Events' }).click();
  await expect(page.getByText('Hosting: Rented → At home')).toBeVisible();
});

test('says why it cannot be corrected any more, and what to do', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addMachines });
  await openMachine(page, address, 'amber');
  await button(page, 'Edit Hosting').click();
  const drawer = page.getByRole('dialog', { name: 'This machine is at home' });
  await expect(drawer).toContainText('Fleet has already worked on this machine as one that is rented');
  await expect(drawer).toContainText('add it as a new machine with another name');
  await expect(drawer.getByRole('button', { name: 'Review changes' })).toHaveCount(0);
  await takeScreenshot(page, 'change-hosting-refused');
});

test('offers only the kinds that a machine can become', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addMachines });
  await openMachine(page, address, 'copper');
  await button(page, 'Edit Kind').click();
  await page.getByRole('combobox', { name: 'Kind' }).click();
  const options = page.locator('.ant-select-item-option');
  await expect(options).toHaveCount(3);
  // Storage has a main role of its own, which this machine does not have.
  await expect(options.filter({ hasText: 'SFTP storage' })).toHaveCount(0);
});

test('warns about a private address that another machine has', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addMachines });
  await openPage(page, `${address}/machines/new`);
  await page.getByRole('radio', { name: 'At home', exact: true }).check();
  await page.getByLabel('IP address', { exact: true }).fill('192.168.1.5');
  await page.getByRole('radio', { name: /Applications/ }).check();
  await button(page, 'Continue').click();
  const warning = page.getByRole('dialog', { name: 'copper has the address 192.168.1.5 too' });
  await expect(warning).toContainText('different networks');
  await takeScreenshot(page, 'same-private-address');
  await warning.getByRole('button', { name: 'Change the address' }).click();
  await expect(warning).toBeHidden();
  await expect(page.getByText('Where is it?')).toHaveCount(0);
  await button(page, 'Continue').click();
  await warning.getByRole('button', { name: 'Use it anyway' }).click();
  await expect(page.getByText('Where is it?')).toBeVisible();

  await openMachine(page, address, 'amber');
  await page.getByRole('tab', { name: 'Addresses' }).click();
  await button(page, 'Add an address').click();
  await page.getByRole('dialog', { name: 'Add an address' }).getByLabel('IP address').fill('192.168.1.5');
  await page.getByRole('dialog', { name: 'Add an address' }).getByRole('button', { name: 'Add', exact: true }).click();
  await warning.getByRole('button', { name: 'Use it anyway' }).click();
  await expect(page.getByText('Address added')).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: '192.168.1.5' })).toBeVisible();
});
