import type { Page } from '@playwright/test';
import { reservedLabel, setting } from '../../src/server/database/schema';
import { exampleKeys, startFakePorkbun } from '../fakePorkbun';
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
  const panel = page.getByTestId('getting-started');
  const lines = panel.getByRole('list', { name: 'Not set up yet' }).getByRole('listitem');
  await expect(lines).toHaveCount(8);
  await expect(lines.getByText('Not set up', { exact: true })).toHaveCount(8);
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await panel.getByRole('link', { name: 'Fleet host' }).click();

  // What the installer knows is filled in already.
  const central = page.getByTestId('central_machine');
  await expect(central.getByLabel('Name', { exact: true })).toHaveValue('atlas');
  await expect(central.getByText('192.0.2.10')).toBeVisible();
  await expect(central.getByTestId('identifier')).toHaveText('mgt01.nyc');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'fleet-host');
  await central.getByRole('button', { name: 'Register' }).click();
  await expect(central.getByText('Registered as atlas (mgt01.nyc)')).toBeVisible();

  await openPage(page, address);
  await expect(panel.getByRole('link', { name: 'Fleet host' })).toHaveCount(0);
  await page.getByRole('link', { name: 'atlas', exact: true }).locator('visible=true').click();
  await expect(page.getByText('Ubuntu 24.04.5 LTS')).toBeVisible();
  await expect(page.getByText('Not detected yet')).toHaveCount(0);
  await page.getByRole('tab', { name: 'Addresses' }).click();
  await expect(page.getByText("The provider's internal address on eth0")).toBeVisible();

  await openPage(page, address);
  await panel.getByRole('link', { name: 'Reserved names' }).click();
  await expect(page).toHaveURL(/\/settings\/general#reserved-names-card$/);
  const reserved = page.getByTestId('reserved_names');
  await reserved.getByLabel('One name per line').fill('copper app01.nyc\nNot a name!');
  await expect(reserved.getByText('Line 2')).toBeVisible();
  await expect(reserved.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await reserved.getByLabel('One name per line').fill('copper app01.nyc\nmarble');
  await reserved.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();

  await openPage(page, `${address}/machines/new`);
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
  await goToName('I have not ordered it yet');
  await page.getByLabel('Choose a name').fill('marble');
  await expect(page.getByText('so another machine already has it')).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reserve this name' })).toBeDisabled();

  await goToName('Yes, I have its IP address');
  const save = page.getByRole('button', { name: 'Add this machine' });
  await page.getByLabel('Choose a name').fill('copper');
  await page.getByRole('checkbox', { name: 'Yes, this is copper' }).check();
  await expect(page.getByText('It gets app01.lon instead of sto03.fra')).toBeVisible();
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
  await openPage(page, `${address}/settings/general`);
  await expect(page.getByTestId('reserved_names')).not.toContainText('marble');
});

const panelOf = (page: Page) => page.getByTestId('getting-started');

test('each line of the panel leads to the place where it is entered', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet();
  const places = [
    { title: 'Fleet host', url: '/machines/fleet-host', card: 'central_machine' },
    { title: 'Reserved names', url: '/settings/general#reserved-names-card', card: 'reserved_names' },
    { title: 'Tailscale', url: '/settings/integrations#tailscale-card', card: 'tailscale' },
    { title: 'Porkbun', url: '/settings/integrations#porkbun-card', card: 'porkbun' },
    { title: 'Dokploy', url: '/settings/integrations#dokploy-card', card: 'dokploy' },
    { title: 'Heartbeat', url: '/settings/integrations#heartbeat-card', card: 'heartbeat' },
    { title: 'Log servers', url: '/settings/integrations#log-servers-card', card: 'log-servers' },
    { title: 'Location lookup', url: '/settings/integrations#location-lookup-card', card: 'location-lookup' },
  ];
  for (const { title, url, card } of places) {
    await openPage(page, address);
    await panelOf(page).getByRole('link', { name: title }).click();
    await expect(page).toHaveURL(address + url);
    const top = page.getByTestId(card).locator('.ant-card-head, form').first();
    await expect(top).toBeInViewport();
    // Not hidden below the header, which stays in place while the page scrolls.
    const header = await page.locator('header').first().boundingBox();
    const headerEnd = header ? header.y + header.height : 0;
    await expect.poll(async () => (await top.boundingBox())?.y).toBeGreaterThanOrEqual(headerEnd);
  }
});

test('a key that is entered takes its line away, and one that stops working shows why', async ({
  page,
  startOwnFleet,
}) => {
  const porkbun = await startFakePorkbun();
  try {
    const { address } = await startOwnFleet({
      environment: {
        FLEET_PORKBUN_ADDRESS: porkbun.address,
        FLEET_SECRET_KEY: 'a'.repeat(64),
        FLEET_BASE_DOMAIN: 'example.dev',
      },
    });
    const link = panelOf(page).getByRole('link', { name: 'Porkbun' });
    await openPage(page, address);
    await link.click();
    const card = page.getByTestId('porkbun');
    await card.getByLabel('API key', { exact: true }).fill(exampleKeys.apiKey);
    await card.getByLabel('Secret key').fill(exampleKeys.secretKey);
    await card.getByRole('button', { name: 'Test and save' }).click();
    await expect(page.getByTestId('porkbun-state')).toHaveText('Working');
    await openPage(page, address);
    await expect(panelOf(page)).toBeVisible();
    await expect(link).toHaveCount(0);

    porkbun.domains = [];
    await openPage(page, `${address}/settings/integrations`);
    await card.getByRole('button', { name: 'Test the saved keys' }).click();
    await expect(page.getByTestId('porkbun-state')).toHaveText('Needs attention');
    await openPage(page, address);
    const line = panelOf(page)
      .getByRole('listitem')
      .filter({ has: page.getByRole('link', { name: 'Porkbun' }) });
    await expect(line.getByText('Not working')).toBeVisible();
    await expect(line).toContainText('This key cannot see the domain example.dev');
  } finally {
    await porkbun.stop();
  }
});

test('lines can be skipped and brought back, and the panel goes with the last one', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet();
  await openPage(page, address);
  const panel = panelOf(page);
  const showSkipped = panel.getByRole('button', { name: 'Show skipped' });
  const skip = (title: string) => panel.getByRole('button', { name: `Skip ${title}` }).click();
  await expect(showSkipped).toHaveCount(0);
  await skip('Tailscale');
  await expect(panel.getByRole('link', { name: 'Tailscale' })).toHaveCount(0);
  await showSkipped.click();
  const skipped = panel.getByRole('list', { name: 'Skipped' });
  await expect(skipped.getByRole('link', { name: 'Tailscale' })).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'getting-started');
  await skipped.getByRole('button', { name: 'Bring back Tailscale' }).click();
  await expect(skipped).toHaveCount(0);

  for (const title of ['Fleet host', 'Reserved names', 'Tailscale', 'Porkbun', 'Dokploy', 'Heartbeat']) {
    await skip(title);
    await expect(panel.getByRole('button', { name: `Skip ${title}` })).toHaveCount(0);
  }
  // The location lookup stays open, and does not keep the panel, because Fleet works without it.
  await expect(panel.getByRole('link', { name: 'Location lookup' })).toBeVisible();
  await skip('Log servers');
  await expect(panel).toHaveCount(0);
  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.getByText('No machines yet').locator('visible=true')).toBeVisible();
  await expect(panel).toHaveCount(0);

  // What was skipped can still be done. Without the installer's settings the owner types the name and chooses the place.
  await openPage(page, `${address}/machines/new`);
  await page.getByRole('link', { name: 'Register the Fleet host' }).click();
  const central = page.getByTestId('central_machine');
  await central.getByLabel('Name', { exact: true }).fill('atlas');
  await page.getByRole('combobox', { name: 'Where is it?' }).fill('Utrecht');
  await pick(page, 'Utrecht, UT, NL (utc)');
  await expect(central.getByTestId('identifier')).toHaveText('mgt01.utc');
  await central.getByRole('button', { name: 'Register' }).click();
  await expect(central.getByText('Registered as atlas (mgt01.utc)')).toBeVisible();
});

test('an installation that finished the setup of an earlier version sees only what is new, until it is skipped', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet({
    prepare: (database) => {
      database.insert(reservedLabel).values({ name: 'marble' }).run();
      const value = ['tailscale', 'porkbun', 'heartbeat', 'central_machine'];
      database.insert(setting).values({ key: 'setup_skipped_items', value }).run();
    },
  });
  await openPage(page, address);
  const lines = panelOf(page).getByRole('list', { name: 'Not set up yet' }).getByRole('link');
  await expect(lines).toHaveText(['Dokploy', 'Log servers', 'Location lookup']);
  await panelOf(page).getByRole('button', { name: 'Skip Dokploy' }).click();
  await expect(lines).toHaveCount(2);
  await panelOf(page).getByRole('button', { name: 'Skip Log servers' }).click();
  await expect(panelOf(page)).toHaveCount(0);
  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.getByText('No machines yet').locator('visible=true')).toBeVisible();
  await expect(panelOf(page)).toHaveCount(0);
});

test('the Fleet host takes the name that was reserved for it', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    prepare: (database) => database.insert(reservedLabel).values({ name: 'marble', identifier: 'mgt07.nyc' }).run(),
  });
  await openPage(page, `${address}/machines/fleet-host`);
  const central = page.getByTestId('central_machine');
  await central.getByLabel('Name', { exact: true }).fill('marble');
  await page.getByRole('combobox', { name: 'Where is it?' }).fill('New Y');
  await pick(page, 'New York, NY, US (nyc)');
  await expect(central.getByTestId('identifier')).toHaveText('mgt07.nyc');
  await central.getByRole('button', { name: 'Register' }).click();
  await expect(central.getByText('Registered as marble (mgt07.nyc)')).toBeVisible();
});
