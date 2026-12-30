import { reservedLabel } from '../../src/server/database/schema';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  takeScreenshot,
  test,
} from './helpers';

test('from an empty database to the first new machine', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true });
  await openPage(page, address);
  await expect(page.getByText('No machines yet').locator('visible=true')).toBeVisible();
  await takeScreenshot(page, 'dashboard-empty');
  await page.getByRole('link', { name: 'Continue' }).click();

  // What the installer knows is filled in already.
  const central = page.getByTestId('central_machine');
  await expect(central.getByLabel('Name', { exact: true })).toHaveValue('atlas');
  await expect(central.getByText('192.0.2.10')).toBeVisible();
  await expect(central.getByTestId('identifier')).toHaveText('mgt01.nyc');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'setup-open');
  await central.getByRole('button', { name: 'Register' }).click();
  await expect(central.getByText('Registered as atlas (mgt01.nyc)')).toBeVisible();

  const machinePage = await page.context().newPage();
  await openPage(machinePage, address);
  await machinePage.getByRole('link', { name: 'atlas', exact: true }).locator('visible=true').click();
  await expect(machinePage.getByText('Ubuntu 24.04.5 LTS')).toBeVisible();
  await expect(machinePage.getByText('Not detected yet')).toHaveCount(0);
  await machinePage.getByRole('tab', { name: 'Addresses' }).click();
  await expect(machinePage.getByText("The provider's internal address on eth0")).toBeVisible();
  await machinePage.close();

  const reserved = page.getByTestId('reserved_names');
  await reserved.getByLabel('One name on each line').fill('copper app01.nyc\nNot a name!');
  await expect(reserved.getByText('Line 2')).toBeVisible();
  await expect(reserved.getByRole('button', { name: 'Save names' })).toBeDisabled();
  await reserved.getByLabel('One name on each line').fill('copper app01.nyc\nmarble');
  await reserved.getByRole('button', { name: 'Save names' }).click();
  await page.getByRole('button', { name: 'Skip Tailscale' }).click();
  await page.getByRole('button', { name: 'Skip Porkbun' }).click();
  await expect(page.getByText('The first-run setup is finished')).toBeVisible();
  await takeScreenshot(page, 'setup-finished');

  await page.getByRole('link', { name: 'Add your next machine' }).click();
  await page.getByRole('radio', { name: /Applications/ }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Enter an IPv4 or IPv6 address')).toBeVisible();
  await page.getByLabel('IP address', { exact: true }).fill('10.0.0.5');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('10.0.0.5 is a private address')).toBeVisible();
  await page.getByLabel('IP address', { exact: true }).fill('198.51.100.20');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'add-machine-1-machine');
  await page.getByRole('button', { name: 'Continue' }).click();

  // The suggestion is there, and nothing goes on until the owner confirms it.
  await expect(page.getByText('Detected from IP: Frankfurt am Main, Hesse, DE')).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'add-machine-2-location');
  await page.getByRole('combobox', { name: 'Where is it?' }).fill('New Y');
  await page.getByTitle('New York, NY, US (nyc)').last().click();
  await expect(page.getByText('Your choice is kept')).toBeVisible();
  await takeScreenshot(page, 'add-machine-2-disagreement');
  await page.getByRole('button', { name: 'Confirm New York' }).click();

  const names = page.getByRole('radiogroup', { name: 'Suggested names' });
  await expect(names.getByRole('radio')).toHaveCount(5);
  for (const taken of ['atlas', 'copper', 'marble']) {
    await expect(names.getByRole('radio', { name: taken })).toHaveCount(0);
    await page.getByLabel('Choose a name').fill(taken);
    await expect(page.getByText(new RegExp(`^${taken} is `))).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add this machine' })).toBeDisabled();
  }
  await page.getByLabel('Choose a name').fill('harbor');
  // The first number is on the list of reserved names.
  await expect(page.getByTestId('identifier')).toHaveText('app02.nyc');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'add-machine-3-name');
  await page.getByRole('button', { name: 'Add this machine' }).click();

  await expect(page).toHaveURL(/\/machines\/[0-9a-f-]{36}$/);
  await expect(page.locator('.ant-page-header-heading')).toContainText('harbor');
  await expect(page.locator('.ant-page-header-heading')).toContainText('app02.nyc');
  await page.getByRole('tab', { name: 'Addresses' }).click();
  await expect(page.getByRole('tabpanel', { name: 'Addresses' }).getByText('198.51.100.20')).toBeVisible();
});

test('parts can be skipped and done later', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet();
  await openPage(page, `${address}/settings/setup`);
  await page.getByRole('button', { name: 'Skip This machine' }).click();
  await page.getByRole('button', { name: 'Skip Reserved names' }).click();
  await page.getByRole('button', { name: 'Skip Tailscale' }).click();
  await page.getByRole('button', { name: 'Skip Porkbun' }).click();
  await expect(page.getByText('The first-run setup is finished')).toBeVisible();
  await openPage(page, address);
  await expect(page.getByText('The setup is not finished')).toHaveCount(0);

  // Without the installer's settings the owner types the name and chooses the place.
  await openPage(page, `${address}/settings/setup`);
  const central = page.getByTestId('central_machine');
  await central.getByLabel('Name', { exact: true }).fill('atlas');
  await page.getByRole('combobox', { name: 'Where is it?' }).fill('Utrecht');
  await page.getByTitle('Utrecht, UT, NL (utc)').last().click();
  await expect(central.getByTestId('identifier')).toHaveText('mgt01.utc');
  await central.getByRole('button', { name: 'Register' }).click();
  await expect(central.getByText('Registered as atlas (mgt01.utc)')).toBeVisible();
});

test('the machine that Fleet runs on takes the name that was reserved for it', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    prepare: (database) => database.insert(reservedLabel).values({ name: 'marble', identifier: 'mgt07.nyc' }).run(),
  });
  await openPage(page, `${address}/settings/setup`);
  const central = page.getByTestId('central_machine');
  await central.getByLabel('Name', { exact: true }).fill('marble');
  await page.getByRole('combobox', { name: 'Where is it?' }).fill('New Y');
  await page.getByTitle('New York, NY, US (nyc)').last().click();
  await expect(central.getByTestId('identifier')).toHaveText('mgt07.nyc');
  await central.getByRole('button', { name: 'Register' }).click();
  await expect(central.getByText('Registered as marble (mgt07.nyc)')).toBeVisible();
});
