import type { Locator } from '@playwright/test';
import { firstRoles } from '../../src/server/seed/roles';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  isPhone,
  takeScreenshot,
  test,
} from './helpers';

const rolesToChoose = firstRoles.filter(({ code }) => code !== 'mgt');

type FirstRole = (typeof firstRoles)[number];

async function expectHints(place: Locator, role: FirstRole) {
  for (const hint of [role.hintMattersMost, role.hintMattersLess, role.hintStartingPoint]) {
    await expect(place.getByText(hint, { exact: true })).toBeVisible();
  }
  await expect(place.getByText('starting points, not rules')).toBeVisible();
}

test('every role shows its hints where it is chosen', async ({ page }, { project }) => {
  await openPage(page, '/machines/new');
  const roles = page.getByRole('list', { name: 'Roles' });
  await expect(roles.getByRole('listitem')).toHaveCount(rolesToChoose.length);
  for (const role of rolesToChoose) {
    await expect(roles.getByText(role.hintSummary)).toBeVisible();
    const button = page.getByRole('button', { name: `What ${role.name} needs` });
    if (isPhone(project.name)) {
      await button.tap();
    } else {
      await button.hover();
    }
    const popover = page.getByRole('tooltip').filter({ hasText: role.hintStartingPoint });
    await expectHints(popover, role);
    await expectNoSidewaysScrolling(page);
    await expectCardsToHoldTheirContent(page);
    if (role.code === 'app') await takeScreenshot(page, 'role-hints');
    // Away from it, so that the next one is alone.
    if (isPhone(project.name)) {
      await page.getByText('Add a machine', { exact: true }).last().tap();
    } else {
      await page.mouse.move(0, 0);
    }
    await expect(popover).toBeHidden();
  }
});

test('a machine is hardware, and its role makes it a Proxmox node', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet();
  await openPage(page, `${address}/machines/new`);
  await takeScreenshot(page, 'add-vps');
  await page.getByRole('combobox', { name: 'What is it?' }).click();
  const options = page.locator('.ant-select-item-option');
  await expect(options).toHaveText([
    'VPS',
    'Dedicated serverAny physical machine, rented or at home',
    'SFTP storage',
    'Network deviceRouter, firewall, switch or access point',
  ]);
  await takeScreenshot(page, 'add-kinds');
  await options.nth(1).click();
  await page.getByRole('radio', { name: /Proxmox node/ }).check();
  await page.getByLabel('IP address', { exact: true }).fill('198.51.100.20');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'add-proxmox-node');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('combobox', { name: 'Where is it?' }).fill('Lond');
  await page.getByTitle('London, LND, GB (lon)').last().click();
  await page.getByRole('button', { name: 'Confirm London' }).click();
  await page.getByLabel('Choose a name').fill('harbor');
  await expect(page.getByTestId('identifier')).toHaveText('pve01.lon');
  await page.getByRole('button', { name: 'Add this machine' }).click();
  await expect(page.locator('.ant-page-header-heading')).toContainText('pve01.lon');
  const inventory = page.locator('.machine-details').first();
  await expect(inventory).toContainText('Dedicated server');
  await expect(inventory).toContainText('Proxmox node');
});

test('the buying guide opens over the page', async ({ page }, { project }) => {
  await openPage(page, '/machines/new');
  const button = page.getByRole('button', { name: 'What Proxy needs' });
  await (isPhone(project.name) ? button.tap() : button.hover());
  await page.getByRole('button', { name: 'Read the full buying guide' }).click();
  const guide = page.getByRole('dialog', { name: 'Choosing what to buy' });
  await expect(guide.getByText('Not tested yet')).toBeVisible();
  await expect(guide.getByRole('table')).toBeVisible();
  await expect(guide.getByText('Full virtualization (KVM).')).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'buying-guide');
});

test('every role shows its hints on the order card', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true });
  for (const role of rolesToChoose) {
    await openPage(page, `${address}/machines/new`);
    await page.getByRole('radio', { name: "I haven't ordered it yet" }).check();
    await page.getByRole('radio', { name: new RegExp(role.name) }).check();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('combobox', { name: 'Where is it?' }).fill('Lond');
    await page.getByTitle('London, LND, GB (lon)').last().click();
    await page.getByRole('button', { name: 'Confirm London' }).click();
    const name = `harbor-${role.code}`;
    await page.getByLabel('Choose a name').fill(name);
    await expect(page.getByTestId('identifier')).toHaveText(`${role.code}01.lon`);
    await page.getByRole('button', { name: 'Reserve this name' }).click();

    const card = page.getByTestId('order-card');
    await expect(card.getByText(role.hintSummary)).toBeVisible();
    await expectHints(card, role);
    await expect(card.getByText(`${name}.example.dev`)).toBeVisible();
    // The identifier can change, so it must not end up as a hostname.
    await expect(card.getByText(`${role.code}01.lon`)).toHaveCount(0);
    await expectNoSidewaysScrolling(page);
    await expectCardsToHoldTheirContent(page);
    if (role.code === 'app') await takeScreenshot(page, 'order-card');
  }
});

test('an order gets its address later, or is cancelled', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet();
  const order = async (name: string) => {
    await openPage(page, `${address}/machines/new`);
    await page.getByRole('radio', { name: "I haven't ordered it yet" }).check();
    await page.getByRole('radio', { name: /Proxy/ }).check();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('combobox', { name: 'Where is it?' }).fill('Lond');
    await page.getByTitle('London, LND, GB (lon)').last().click();
    await page.getByRole('button', { name: 'Confirm London' }).click();
    await page.getByLabel('Choose a name').fill(name);
    await expect(page.getByTestId('identifier')).toHaveText('prx01.lon');
    await page.getByRole('button', { name: 'Reserve this name' }).click();
    await expect(page.getByTestId('order-card')).toBeVisible();
  };

  await order('harbor');
  await page.getByRole('button', { name: 'Cancel the order' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Cancel the order' }).click();
  await expect(page.getByText('No machines yet').locator('visible=true')).toBeVisible();

  // Both the name and the identifier are free again.
  await order('harbor');
  await page.getByRole('button', { name: 'I have its IP address' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add an address' });
  await dialog.getByLabel('IP address').fill('10.0.0.5');
  await dialog.getByRole('button', { name: 'Add' }).click();
  await expect(page.getByText('10.0.0.5 is a private address')).toBeVisible();
  await dialog.getByLabel('IP address').fill('192.0.2.30');
  await dialog.getByRole('button', { name: 'Add' }).click();
  await expect(
    page.getByRole('dialog', { name: 'The lookup says New York, New York, US, and you chose London' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'OK' }).click();
  await expect(page.getByTestId('order-card')).toHaveCount(0);
  await expect(page.getByText('Added, but not set up yet')).toBeVisible();
});
