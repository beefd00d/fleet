import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { location, machine } from '../../src/server/database/schema';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  isPhone,
  openPage,
  pick,
  takeScreenshot,
  test,
} from './helpers';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
/** The label with its value, as the page of a machine shows them. */
const detail = (page: Page, label: string) =>
  page.locator('.ant-descriptions-item-container').filter({ has: page.getByText(label, { exact: true }) });
const tabs = (page: Page) => page.getByRole('tab');

async function expectToFit(page: Page) {
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
}

const chooseHome = (page: Page) => page.getByRole('radio', { name: 'At home', exact: true }).check();

async function chooseKind(page: Page, kind: string) {
  await page.getByRole('combobox', { name: 'What is it?' }).click();
  await pick(page, kind);
}

async function confirmLondon(page: Page) {
  await page.getByRole('combobox', { name: 'Where is it?' }).fill('Lond');
  await pick(page, 'London, LND, GB (lon)');
  await button(page, 'Confirm London').click();
}

test('adds a server at home without a public address', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true });
  await openPage(page, `${address}/machines/new`);
  await chooseHome(page);
  // A VPS cannot be at home, so the kind changes with the place.
  await expect(page.locator('.ant-select').filter({ hasText: 'Dedicated server' })).toBeVisible();
  await expect(page.getByText('reaches the first machine there over Tailscale')).toBeVisible();
  await expect(page.getByText('Do you have the machine already?')).toHaveCount(0);
  await page.getByLabel('IP address', { exact: true }).fill('192.168.1');
  await page.getByRole('radio', { name: /Applications/ }).check();
  await button(page, 'Continue').click();
  await expect(page.locator('.ant-form-item-explain-error')).toBeVisible();
  await page.getByLabel('IP address', { exact: true }).fill('192.168.1.20');
  await page.getByRole('switch', { name: 'Is it always on?' }).click();
  await expectToFit(page);
  await takeScreenshot(page, 'add-home-server');
  await button(page, 'Continue').click();

  await expect(page.getByText('Choose the nearest city')).toBeVisible();
  await expect(page.getByText('Detected from IP')).toHaveCount(0);
  await expect(button(page, 'Confirm')).toBeDisabled();
  await confirmLondon(page);
  await page.getByLabel('Choose a name').fill('harbor');
  await expect(page.getByTestId('identifier')).toHaveText('app01.lon');
  await expect(page.getByText('Dedicated server, at home')).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'add-home-server-name');
  await button(page, 'Add this machine').click();

  await expect(page.locator('.ant-page-header-heading')).toContainText('app01.lon');
  await expect(detail(page, 'Hosting')).toContainText('At home');
  await expect(detail(page, 'Always on')).toContainText('No');
  await expect(detail(page, 'Provider')).toBeHidden();
  await expect(button(page, 'Set up')).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'home-server');

  // The next one at home starts at the same place, and needs no address at all.
  await openPage(page, `${address}/machines/new`);
  await chooseHome(page);
  await page.getByRole('radio', { name: /Applications/ }).check();
  await button(page, 'Continue').click();
  await button(page, 'Confirm London').click();
  await page.getByLabel('Choose a name').fill('storm');
  await button(page, 'Add this machine').click();
  await expect(page.locator('.ant-page-header-heading')).toContainText('app02.lon');
  // It is not on the tailnet yet.
  await page.getByRole('button', { name: 'Edit Home gateway', exact: true }).click();
  await page.getByRole('switch', { name: 'Home gateway' }).click();
  await page.getByRole('form', { name: 'Edit Home gateway' }).getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('The home gateway must be on your tailnet')).toBeVisible();
});

test('adds a network device, which has no role and is never set up', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true });
  await openPage(page, `${address}/machines/new`);
  await chooseHome(page);
  await chooseKind(page, 'Network device');
  await expect(page.getByText('Fleet never changes a network device and never sets it up')).toBeVisible();
  await expect(page.getByText('What is it for?')).toHaveCount(0);
  await button(page, 'Continue').click();
  await expect(page.locator('.ant-form-item-explain-error')).toBeVisible();
  await page.getByLabel('IP address', { exact: true }).fill('192.168.1.1');
  await page.getByLabel('Product name', { exact: true }).fill('Example Router 5');
  await page.getByLabel('Notes', { exact: true }).fill('A copy of the settings is in the safe');
  await expectToFit(page);
  await takeScreenshot(page, 'add-network-device');
  await button(page, 'Continue').click();
  await confirmLondon(page);
  await page.getByLabel('Choose a name').fill('copper');
  await expect(page.getByText('Identifier', { exact: true })).toHaveCount(0);
  await expectToFit(page);
  await takeScreenshot(page, 'add-network-device-name');
  await button(page, 'Add this machine').click();

  await expect(page.locator('.ant-page-header-heading')).toContainText('copper');
  await expect(page.getByText('Fleet never sets up a network device and never changes anything on it')).toBeVisible();
  await expect(button(page, 'Set up')).toHaveCount(0);
  await expect(tabs(page)).toHaveText(['Overview', 'Uptime', 'Costs', 'Addresses', 'Events']);
  await expect(detail(page, 'Product name')).toContainText('Example Router 5');
  for (const label of ['Role', 'Additional roles', 'Home gateway', 'Full hostname']) {
    await expect(detail(page, label)).toHaveCount(0);
  }
  await expectToFit(page);
  await takeScreenshot(page, 'network-device');
  await button(page, 'Change location').click();
  await expect(page.getByRole('dialog').getByText('What is it for?')).toHaveCount(0);
});

test('adds SFTP storage with its costs, and never sets it up', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true });
  await openPage(page, `${address}/machines/new`);
  await chooseKind(page, 'SFTP storage');
  for (const label of ['IP address', 'What is it for?', 'Do you have the machine already?']) {
    await expect(page.getByText(label, { exact: true })).toHaveCount(0);
  }
  await page.getByLabel('Provider', { exact: true }).fill('Example Hosting');
  await page.keyboard.press('Escape');
  await page.getByLabel('Price per term', { exact: true }).fill('a lot');
  await page.getByLabel('Term', { exact: true }).fill('12');
  await page.getByLabel('Renewal date', { exact: true }).fill('2027-03-01');
  await button(page, 'Continue').click();
  await expect(page.locator('.ant-form-item-explain-error')).toBeVisible();
  await page.getByLabel('Price per term', { exact: true }).fill('48');
  await expectToFit(page);
  await takeScreenshot(page, 'add-sftp-storage');
  await button(page, 'Continue').click();
  await confirmLondon(page);
  await page.getByLabel('Choose a name').fill('marble');
  await expect(page.getByTestId('identifier')).toHaveText('sto01.lon');
  await expectToFit(page);
  await takeScreenshot(page, 'add-sftp-storage-name');
  await button(page, 'Add this machine').click();

  await expect(page.locator('.ant-page-header-heading')).toContainText('sto01.lon');
  await expect(page.getByText('SFTP storage is only a login, so there is nothing for Fleet to set up')).toBeVisible();
  await expect(button(page, 'Set up')).toHaveCount(0);
  await expect(tabs(page)).toHaveText(['Overview', 'Checks', 'Storage', 'Uptime', 'Costs', 'Events']);
  await expect(detail(page, 'Provider')).toContainText('Example Hosting');
  await expectToFit(page);
  await takeScreenshot(page, 'sftp-storage');
  await page.getByRole('tab', { name: 'Costs' }).click();
  await expect(detail(page, 'Per month')).toContainText('$4.00');
  await expect(detail(page, 'Port speed')).toHaveCount(0);

  // A tab that this kind does not have.
  await openPage(page, `${page.url().split('?')[0]}?tab=disks`);
  await expect(page.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
});

test('counts and shows only what can be known on the dashboard', async ({ page, startOwnFleet }, { project }) => {
  const { address } = await startOwnFleet({
    prepare: (database) => {
      const { id: locationId } = database.select().from(location).where(eq(location.city, 'London')).get() ?? {
        id: '',
      };
      database
        .insert(machine)
        .values({ name: 'copper', kind: 'network_device', hosting: 'home', lifecycle: 'active', locationId })
        .run();
    },
  });
  await openPage(page, address);
  await expect(page.getByRole('link', { name: 'copper', exact: true }).locator('visible=true')).toBeVisible();
  await expect(page.getByText(/without a price/)).toHaveCount(0);
  await expectToFit(page);
  if (!isPhone(project.name)) await expect(page.getByRole('row', { name: /copper/ })).toContainText('----London---');
});
