import { integrationState } from '../../src/server/database/schema';
import { exampleClient } from '../fakeTailscale';
import { expect, expectNoSidewaysScrolling, openPage, pick, takeScreenshot, test } from './helpers';
import { addManyMachines } from './manyMachines';
import { addDevices, addPollState } from './monitoringData';

test('lists devices that Fleet does not know, and links, ignores or adds them', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    prepare: (database) => {
      addManyMachines(database, 1);
      addDevices(database);
      addPollState(database);
    },
  });
  await openPage(page, `${address}/discovered`);
  const found = page.getByRole('list', { name: 'Found' });
  await expect(found.getByRole('button', { name: 'Ignore' })).toHaveCount(3);
  await expect(page.getByText(/^Tailscale was last read/)).toBeVisible();
  await expect(found.getByText('It may be machine-01 after a reinstallation', { exact: false })).toBeVisible();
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
  await expect(links).toContainText('machine-01-1 in Tailscale is machine-01');
  await links.getByRole('button', { name: 'Remove link' }).click();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(cardOf('machine-01-1')).toHaveCount(1);

  await cardOf('basalt').getByRole('button', { name: 'Add as a new machine' }).click();
  await expect(page.getByText('This adds basalt, which was found in Tailscale')).toBeVisible();
  await page.getByRole('radio', { name: 'At home', exact: true }).check();
  await page.getByRole('radio', { name: /Applications/ }).check();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('combobox', { name: 'Where is it?' }).fill('Lond');
  await pick(page, 'London, LND, GB (lon)');
  await page.getByRole('button', { name: 'Confirm London' }).click();
  await expect(page.getByLabel('Choose a name')).toHaveValue('basalt');
  await page.getByRole('button', { name: 'Add this machine' }).click();
  await expect(page.locator('.ant-page-header-heading')).toContainText('app01.lon');
  await openPage(page, `${address}/discovered`);
  await expect(links).toContainText('basalt in Tailscale is basalt');
  await expect(cardOf('basalt')).toHaveCount(0);
});

test('says why Tailscale cannot be read, and how old the list is', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    prepare: (database) => addPollState(database, 120, 'Tailscale cannot be reached'),
  });
  await openPage(page, `${address}/discovered`);
  await expect(page.getByText('This data is outdated').first()).toBeVisible();
  await expect(page.getByText('Tailscale cannot be reached').first()).toBeVisible();
  await expect(page.getByText('Nothing to review')).toBeVisible();
});

test('says on the dashboard why Tailscale has never been read', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    environment: {
      FLEET_TAILSCALE_CLIENT_ID: exampleClient.clientId,
      FLEET_TAILSCALE_CLIENT_SECRET: exampleClient.clientSecret,
    },
    prepare: (database) =>
      database
        .insert(integrationState)
        .values({
          integration: 'tailscale',
          lastAttemptAt: new Date(),
          problem: 'The client has no permission to read devices',
        })
        .run(),
  });
  await openPage(page, address);
  await expect(page.getByText('Tailscale cannot be read')).toBeVisible();
  await expect(page.getByText('The client has no permission to read devices')).toBeVisible();
});

test('says nothing on the dashboard about services that nobody has set up', async ({ page, startOwnFleet }) => {
  const problem = 'It is not set up. Connect it in Settings > Integrations';
  const { address } = await startOwnFleet({
    prepare: (database) =>
      database
        .insert(integrationState)
        .values(['pulse', 'tailscale'].map((integration) => ({ integration, lastAttemptAt: new Date(), problem })))
        .run(),
  });
  await openPage(page, address);
  await expect(page.getByRole('link', { name: 'Fleet' }).first()).toBeVisible();
  await expect(page.getByText('cannot be read')).toHaveCount(0);
  await expect(page.getByText(problem)).toHaveCount(0);
});

test('changes a limit, and refuses one that makes no sense', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet();
  await openPage(page, `${address}/settings/health`);
  const disk = page.getByLabel('Disk usage');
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
