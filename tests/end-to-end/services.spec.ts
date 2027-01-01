import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { integrationLink, machine, service } from '../../src/server/database/schema';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  isPhone,
  openPage,
  openTab,
  takeScreenshot,
  test,
} from './helpers';
import { addManyMachines } from './manyMachines';
import { addServices } from './serviceData';

const entries = (page: Page, projectName: string) =>
  isPhone(projectName)
    ? // Not the domains, which are a list in each of them.
      page.getByRole('list', { name: 'Services' }).locator('> li')
    : page.locator('.ant-table-row');

function prepare(database: Database) {
  addManyMachines(database, 3);
  addServices(database, 4);
  const machines = database.select().from(machine).all();
  database
    .insert(integrationLink)
    .values(
      machines.map(({ id }) => ({
        integration: 'dokploy',
        externalId: id,
        machineId: id,
        matchMethod: 'auto' as const,
      })),
    )
    .run();
  database
    .update(service)
    .set({ domains: ['javascript:alert(1)', 'shop.example.dev'] })
    .where(eq(service.name, 'machine-01-app-1'))
    .run();
}

test('lists what runs on all machines, and finds it by its name and state', async ({ page, startOwnFleet }, {
  project,
}) => {
  const { address } = await startOwnFleet({ prepare });
  await openPage(page, `${address}/services`);
  const rows = entries(page, project.name);
  await expect(rows).toHaveCount(15);
  await expect(rows.filter({ hasText: 'machine-01-app-4' })).toContainText('Stopped');
  await expect(rows.filter({ hasText: 'machine-01-app-4' })).toContainText('Dokploy says done');
  await expect(rows.filter({ hasText: 'machine-01-by-hand' })).toContainText('Not managed by Dokploy');

  const first = rows.filter({ hasText: 'machine-01-app-1' });
  await expect(first.getByRole('link', { name: 'shop.example.dev' })).toHaveAttribute(
    'href',
    'http://shop.example.dev',
  );
  await expect(first).toContainText('javascript:alert(1)');
  await expect(first.getByRole('link', { name: 'javascript' })).toHaveCount(0);
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'services');

  await page.getByRole('searchbox', { name: 'Search services' }).fill('machine-02 by-hand');
  await expect(rows).toHaveCount(1);
  await expect(page).toHaveURL(/text=machine-02/);
  await openPage(page, `${address}/services?state=${encodeURIComponent('["Stopped"]')}`);
  await expect(rows).toHaveCount(3);
});

test('opens the apps of a machine from the dashboard', async ({ page, startOwnFleet }, { project }) => {
  const { address } = await startOwnFleet({ prepare });
  await openPage(page, address);
  const button = page
    .getByRole('button', { name: '4 of 5 running. Show the apps of machine-01' })
    .locator('visible=true');
  const list = page.getByRole('list', { name: 'Apps of this machine' });
  // The list is made with the first use, which must work with the keyboard too and not lose the place on the page.
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(list.getByRole('listitem')).toHaveCount(5);
  await expect(button).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(list).toBeHidden();
  await button.click();
  await expect(list.getByRole('listitem')).toHaveCount(5);
  await page.mouse.click(1, 1);
  await expect(list).toBeHidden();
  await button.click();
  await expect(list.getByRole('listitem')).toHaveCount(5);
  await expect(list).toContainText('Stopped');
  await takeScreenshot(page, 'dashboard-apps');
  await page.getByRole('link', { name: 'Show more about them' }).click();
  await expect(page).toHaveURL(/tab=services/);
  await expect(entries(page, project.name)).toHaveCount(5);
  await expect(page.getByLabel('Machine', { exact: true })).toHaveCount(0);
  await openTab(page, 'Overview');
  await openTab(page, 'Services');
  await takeScreenshot(page, 'machine-services');
});
