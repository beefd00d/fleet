import { machine } from '../../src/server/database/schema';
import { expect, expectNoSidewaysScrolling, openPage, takeScreenshot, test } from './helpers';
import { addManyMachines } from './manyMachines';
import { addDevices, addPollState } from './monitoringData';

test('lists devices that Fleet does not know, and links, ignores or adds them', async ({ page, startOwnFleet }) => {
  let machinesBefore = 0;
  const { address } = await startOwnFleet({
    prepare: (database) => {
      addManyMachines(database, 1);
      addDevices(database);
      addPollState(database);
      machinesBefore = database.select().from(machine).all().length;
    },
  });
  await openPage(page, `${address}/discovered`);
  const found = page.getByRole('list', { name: 'Found' });
  await expect(found.getByRole('button', { name: 'Ignore' })).toHaveCount(3);
  await expect(page.getByText(/^Tailscale was last read/)).toBeVisible();
  await expect(found.getByText('It can be machine-01 after a new installation', { exact: false })).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'discovered');

  const cardOf = (name: string) =>
    found.locator('.ant-card').filter({ has: page.locator('.ant-card-head').getByText(name, { exact: true }) });
  await cardOf('phone-of-sam').getByRole('button', { name: 'Ignore' }).click();
  const ignored = page.getByRole('list', { name: 'Ignored' });
  await expect(ignored.getByText('phone-of-sam')).toBeVisible();
  await expect(cardOf('phone-of-sam')).toHaveCount(0);
  await ignored.getByRole('button', { name: 'Show again' }).click();
  await expect(cardOf('phone-of-sam')).toHaveCount(1);

  // The machine that it probably is, is chosen already.
  await cardOf('machine-01-1').getByRole('button', { name: 'Link' }).click();
  const links = page.getByRole('list', { name: 'Linked by you' });
  await expect(links).toContainText('machine-01-1 of Tailscale is machine-01');
  await links.getByRole('button', { name: 'Remove link' }).click();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(cardOf('machine-01-1')).toHaveCount(1);

  await cardOf('basalt').getByRole('button', { name: 'Add as a new machine' }).click();
  await expect(page.getByText('This adds basalt, which Tailscale knows')).toBeVisible();
  await openPage(page, address);
  await expect(page.getByRole('list', { name: 'Summary' }).getByRole('listitem').first()).toContainText(
    String(machinesBefore),
  );
});

test('says why Tailscale cannot be read, and how old the list is', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    prepare: (database) => addPollState(database, 120, 'Tailscale cannot be reached'),
  });
  await openPage(page, `${address}/discovered`);
  await expect(page.getByText('This is old data').first()).toBeVisible();
  await expect(page.getByText('Tailscale cannot be reached').first()).toBeVisible();
  await expect(page.getByText('Nothing waits for you here')).toBeVisible();
});

test('changes a limit, and refuses one that makes no sense', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet();
  await openPage(page, `${address}/settings/health`);
  const disk = page.getByLabel('Disk used');
  await expect(disk).toHaveValue('85');
  await disk.fill('');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Enter a whole number')).toBeVisible();
  await disk.fill('70');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await page.reload();
  await expect(disk).toHaveValue('70');
});
