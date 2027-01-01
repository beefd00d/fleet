import { reservedLabel } from '../../src/server/database/schema';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  pick,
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
  await expect(reserved.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await reserved.getByLabel('One name on each line').fill('copper app01.nyc\nmarble');
  await reserved.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Skip Tailscale' }).click();
  await page.getByRole('button', { name: 'Skip Porkbun' }).click();
  await page.getByRole('button', { name: 'Skip Dokploy' }).click();
  await page.getByRole('button', { name: 'Skip Heartbeat' }).click();
  await page.getByRole('button', { name: 'Skip Log servers' }).click();
  await page.getByRole('button', { name: 'Skip Location lookup' }).click();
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
  // The detected place is in the list too, but after what was searched for.
  const places = page.locator('.ant-select-item-option');
  await expect(places.first()).toHaveText('New York, NY, US (nyc)');
  await expect(places.last()).toHaveText('Frankfurt, HE, DE (fra)');
  await pick(page, 'New York, NY, US (nyc)');
  await expect(page.getByText('Your choice is kept')).toBeVisible();
  await takeScreenshot(page, 'add-machine-2-disagreement');
  await page.getByRole('button', { name: 'Confirm New York' }).click();

  const names = page.getByRole('radiogroup', { name: 'Suggested names' });
  await expect(names.getByRole('radio')).toHaveCount(5);
  for (const taken of ['atlas', 'copper', 'marble']) {
    await expect(names.getByRole('radio', { name: taken })).toHaveCount(0);
    await page.getByLabel('Choose a name').fill(taken);
    await expect(page.getByText(new RegExp(`^${taken} is (already|on your list)`))).toBeVisible();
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

test('a machine that has a reserved name already is added with it', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    prepare: (database) =>
      database
        .insert(reservedLabel)
        .values([
          { name: 'marble', identifier: 'app05.lon' },
          { name: 'copper', identifier: 'sto03.fra' },
        ])
        .run(),
  });
  const goToName = async (choice: string) => {
    await openPage(page, `${address}/machines/new`);
    await page.getByRole('radio', { name: choice }).check();
    const field = page.getByLabel('IP address', { exact: true });
    if (await field.isVisible()) await field.fill('198.51.100.20');
    await page.getByRole('radio', { name: /Applications/ }).check();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('combobox', { name: 'Where is it?' }).fill('Lond');
    await page.getByTitle('London, LND, GB (lon)').last().click();
    await page.getByRole('button', { name: 'Confirm London' }).click();
  };

  // A machine that does not exist yet cannot have a name already.
  await goToName("I haven't ordered it yet");
  await page.getByLabel('Choose a name').fill('marble');
  await expect(page.getByText('so a machine has it already')).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reserve this name' })).toBeDisabled();

  await goToName('Yes, I have its IP address');
  const save = page.getByRole('button', { name: 'Add this machine' });
  await page.getByLabel('Choose a name').fill('copper');
  await page.getByRole('checkbox', { name: 'Yes, this is copper' }).check();
  await expect(page.getByText('It gets app01.lon, and not sto03.fra')).toBeVisible();
  await expect(save).toBeEnabled();
  // The answer was about the other name.
  await page.getByLabel('Choose a name').fill('marble');
  const confirmation = page.getByRole('checkbox', { name: 'Yes, this is marble' });
  await expect(confirmation).not.toBeChecked();
  await expect(save).toBeDisabled();
  await confirmation.check();
  await expect(page.getByTestId('identifier')).toHaveText('app05.lon');
  await expect(page.getByText('It gets app05.lon, which is reserved with the name')).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'add-reserved-name');
  await save.click();
  await expect(page.locator('.ant-page-header-heading')).toContainText('app05.lon');
  await openPage(page, `${address}/settings/setup`);
  await expect(page.getByTestId('reserved_names')).not.toContainText('marble');
});

test('parts can be skipped and done later', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet();
  await openPage(page, `${address}/settings/setup`);
  await page.getByRole('button', { name: 'Skip This machine' }).click();
  await page.getByRole('button', { name: 'Skip Reserved names' }).click();
  await page.getByRole('button', { name: 'Skip Tailscale' }).click();
  await page.getByRole('button', { name: 'Skip Porkbun' }).click();
  await page.getByRole('button', { name: 'Skip Dokploy' }).click();
  await page.getByRole('button', { name: 'Skip Heartbeat' }).click();
  await page.getByRole('button', { name: 'Skip Log servers' }).click();
  await page.getByRole('button', { name: 'Skip Location lookup' }).click();
  await expect(page.getByText('The first-run setup is finished')).toBeVisible();
  await openPage(page, address);
  await expect(page.getByText('The setup is not finished')).toHaveCount(0);

  // Without the installer's settings the owner types the name and chooses the place.
  await openPage(page, `${address}/settings/setup`);
  const central = page.getByTestId('central_machine');
  await central.getByLabel('Name', { exact: true }).fill('atlas');
  await page.getByRole('combobox', { name: 'Where is it?' }).fill('Utrecht');
  await pick(page, 'Utrecht, UT, NL (utc)');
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
  await pick(page, 'New York, NY, US (nyc)');
  await expect(central.getByTestId('identifier')).toHaveText('mgt07.nyc');
  await central.getByRole('button', { name: 'Register' }).click();
  await expect(central.getByText('Registered as marble (mgt07.nyc)')).toBeVisible();
});
