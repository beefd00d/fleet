import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { machine } from '../../src/server/database/schema';
import { saveLockdownState } from '../../src/server/ssh/lockdownState';
import { expect, expectNoSidewaysScrolling, openPage, isDark, isPhone, pick, takeScreenshot, test } from './helpers';
import { addManyMachines, manyMachines } from './manyMachines';
import { addMonitoring } from './monitoringData';
import { addServices } from './serviceData';

const measuredLoads = 3;
const usableMilliseconds = 5000;
const answerMilliseconds = 500;

const machineRows = (page: Page, projectName: string) =>
  isPhone(projectName)
    ? page.getByRole('list', { name: 'Machines' }).getByRole('listitem')
    : page.locator('.ant-table-row');

/** How light a color is, from 0 to 255. */
const brightness = (color: string) => {
  const parts = (color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
  return parts.reduce((sum, part) => sum + part, 0) / parts.length;
};

test('shows the machines, as a table on a computer and as cards on a phone', async ({ page }, { project }) => {
  await openPage(page, '/');
  const table = page.locator('.ant-table');
  const cards = page.getByRole('list', { name: 'Machines' });
  const shown = isPhone(project.name) ? cards : table;
  const hidden = isPhone(project.name) ? table : cards;

  await expect(shown).toBeVisible();
  await expect(hidden).toBeHidden();
  for (const text of ['atlas', 'mgt01.nyc', 'Fleet host', 'copper', 'app01.nyc', 'Waiting for IP', 'No name yet']) {
    await expect(shown.getByText(text).first()).toBeVisible();
  }
  await expect(shown.getByText('3.8 GB')).toBeVisible();
  await expect(shown.getByText('Unknown').first()).toBeVisible();
  await takeScreenshot(page, 'dashboard');
});

test('warns on the machine where SSH answers from outside again', async ({ page, startOwnFleet }, { project }) => {
  const { address } = await startOwnFleet({
    prepare: (database) => {
      addManyMachines(database);
      const reopened = database.select().from(machine).where(eq(machine.name, 'machine-07')).get();
      if (!reopened) throw new Error('The machine is missing');
      database.update(machine).set({ lifecycle: 'active' }).where(eq(machine.id, reopened.id)).run();
      saveLockdownState(database, reopened.id, { isLockedDown: true, since: '2026-12-30T08:10:00Z', openPorts: [22] });
    },
  });
  await openPage(page, address);
  const rows = machineRows(page, project.name);
  const warned = rows.filter({ hasText: 'SSH is open to the internet' });
  await expect(warned).toHaveCount(1);
  await expect(warned).toContainText('machine-07');
  await expect(warned).toContainText('Warning');
  // Not a fault: nothing watches the machines yet, and the row says so.
  await expect(rows.filter({ hasText: 'Not monitored yet' }).first()).toContainText('Unknown');
  const summary = page.getByRole('list', { name: 'Summary' }).getByRole('listitem');
  await expect(summary.filter({ hasText: 'Warning' })).toContainText('1');
  await expect(summary.filter({ hasText: 'Unknown' })).toContainText('Not monitored yet');
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'dashboard-warning');

  await openPage(page, `${address}/?status=${encodeURIComponent('["Warning"]')}`);
  await expect(rows).toHaveCount(1);
  await rows.getByRole('link', { name: 'machine-07' }).click();
  await expect(page.getByText('SSH is open to the internet').first()).toBeVisible();
});

test('follows the color scheme of the system', async ({ page }, { project }) => {
  await openPage(page, '/');
  const colors = await page.evaluate(() => {
    const { backgroundColor, color } = getComputedStyle(document.body);
    return { backgroundColor, color };
  });
  const [darker, lighter] = isDark(project.name)
    ? [colors.backgroundColor, colors.color]
    : [colors.color, colors.backgroundColor];
  expect(brightness(darker)).toBeLessThan(90);
  expect(brightness(lighter)).toBeGreaterThan(160);

  await page.emulateMedia({ colorScheme: isDark(project.name) ? 'light' : 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-color-scheme', isDark(project.name) ? 'light' : 'dark');
});

test('does not scroll sideways', async ({ page }) => {
  for (const path of ['/', '/machines/fleet-host', '/machines/new']) {
    await openPage(page, path);
    await expectNoSidewaysScrolling(page);
  }
});

test('keeps the numbers in line and inside their cards at every width', async ({ page }, { project }) => {
  test.skip(isPhone(project.name), 'Changes the width of the window by itself');
  await openPage(page, '/');
  for (const width of [390, 768, 992, 1200, 1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    const cards = page.getByRole('list', { name: 'Summary' }).getByRole('listitem');
    await expect(cards).toHaveCount(8);
    await expect
      .poll(
        () =>
          cards.evaluateAll((items) => {
            const boxes = items.map((item) => {
              const number = item.querySelector('.ant-statistic-content')?.getBoundingClientRect();
              const body = item.querySelector('.ant-card-body');
              const { top, width: cardWidth } = item.getBoundingClientRect();
              return {
                cardWidth: Math.round(cardWidth),
                numberTop: Math.round((number?.top ?? 0) - top),
                fits: body !== null && body.scrollWidth <= body.clientWidth,
              };
            });
            return new Set(boxes.map((box) => JSON.stringify(box))).size === 1 && boxes[0]?.fits;
          }),
        { message: `${width} px` },
      )
      .toBe(true);
  }
});

test('opens quickly with 50 machines', async ({ page, startOwnFleet }, { project }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  const rows = machineRows(page, project.name);
  // The first answer also waits until a new process has loaded its code, and a busy computer can hold up any single
  // one. A page that is slow because of its machines is slow every time.
  await openPage(page, address);
  const milliseconds: number[] = [];
  for (let attempt = 1; attempt <= measuredLoads; attempt++) {
    const startedAt = Date.now();
    await openPage(page, address);
    await expect(rows).toHaveCount(manyMachines);
    milliseconds.push(Date.now() - startedAt);
  }
  expect(Math.min(...milliseconds)).toBeLessThan(usableMilliseconds);
});

test('answers in under 500 ms with 100 machines that are monitored and 1000 services', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet({
    prepare: (database) => {
      addManyMachines(database, 100);
      addMonitoring(database);
      // Every seventh machine is not in use.
      addServices(database, 12);
    },
  });
  await openPage(page, address);
  const milliseconds: number[] = [];
  for (let attempt = 1; attempt <= measuredLoads; attempt++) {
    const startedAt = performance.now();
    const answer = await page.request.get(address);
    expect(await answer.text()).toContain('machine-100');
    milliseconds.push(Math.round(performance.now() - startedAt));
  }
  test.info().annotations.push({ type: 'milliseconds', description: milliseconds.join(', ') });
  expect(Math.min(...milliseconds)).toBeLessThan(answerMilliseconds);
});

const monitoredMinutesAgo = (minutesAgo: number) => (database: Database) => {
  addManyMachines(database, 30);
  addMonitoring(database, minutesAgo);
};

test('shows what the services say about the machines', async ({ page, startOwnFleet }, { project }) => {
  const { address } = await startOwnFleet({ prepare: monitoredMinutesAgo(0) });
  await openPage(page, address);
  const rows = machineRows(page, project.name);
  await expect(rows.filter({ hasText: 'At risk' }).first()).toContainText('Critical finding: SSH, Firewall');
  await expect(rows.filter({ hasText: 'Offline, say Pulse and Tailscale' }).first()).toContainText('Down');
  await expect(rows.filter({ hasText: '3.1 / 7.8 GB' }).first()).toContainText('2 security, 11 other');
  await expect(page.getByText('Outdated data')).toHaveCount(0);
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'dashboard-monitored');
});

test('shows how old the data is when the services have stopped', async ({ page, startOwnFleet }, { project }) => {
  const { address } = await startOwnFleet({ prepare: monitoredMinutesAgo(120) });
  await openPage(page, address);
  const rows = machineRows(page, project.name);
  await expect(page.getByText(/^Outdated data from Tailscale, last read/)).toBeVisible();
  await expect(rows.filter({ hasText: 'Only outdated data from Pulse and Tailscale' }).first()).toContainText(
    'Unknown',
  );
  await expect(rows.filter({ hasText: 'Down' })).toHaveCount(0);
  await expect(rows.filter({ hasText: 'Outdated data' }).first()).toContainText('3.1 / 7.8 GB');
  await expectNoSidewaysScrolling(page);
  await rows.filter({ hasText: 'machine-02' }).getByRole('link', { name: 'machine-02' }).click();
  await expect(page.getByRole('list', { name: 'Monitoring' })).toContainText('Tailscale: online (outdated), read');
});

test('stays usable with 50 machines', async ({ page, startOwnFleet }, { project }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  const rows = machineRows(page, project.name);
  await openPage(page, address);
  await expect(rows).toHaveCount(manyMachines);
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'dashboard-50');
  const tooWide = await page.locator('.ant-table-cell .ant-tag').evaluateAll(
    (tags) =>
      tags.filter((tag) => {
        const cell = tag.closest('.ant-table-cell');
        return cell && tag.getBoundingClientRect().right > cell.getBoundingClientRect().right;
      }).length,
  );
  expect(tooWide).toBe(0);

  // A name, an identifier, a provider's label, an address and a purpose.
  const search = page.getByRole('searchbox', { name: 'Search machines' });
  for (const text of ['machine-07', 'prx02.nyc', 'old-label-33', '203.0.113.41', 'number 26']) {
    await search.fill(text);
    await expect(rows).toHaveCount(1);
  }
  await search.fill('mane');
  await search.press('ArrowLeft');
  await search.press('ArrowLeft');
  await search.pressSequentially('chi', { delay: 80 });
  await expect(search).toHaveValue('machine');
  await expect(rows).toHaveCount(manyMachines);
  await search.fill('nothing has this');
  await expect(page.getByText('No machines match this search').locator('visible=true')).toBeVisible();
  await page.getByRole('button', { name: 'Show all machines' }).locator('visible=true').click();
  await expect(rows).toHaveCount(manyMachines);

  await openPage(page, `${address}/?tag=${encodeURIComponent('["client"]')}`);
  await expect(rows).toHaveCount(1);
  await page.getByRole('button', { name: 'Clear' }).click();
  await expect(rows).toHaveCount(manyMachines);

  await page.getByRole('button', { name: 'Filters' }).click();
  await page.getByRole('combobox', { name: 'Kind' }).click();
  await pick(page, 'Dedicated server');
  await takeScreenshot(page, 'dashboard-filter');
  await expect(rows).toHaveCount(5);
  await page.reload();
  await expect(rows).toHaveCount(5);
});

test('keeps the choice of columns and the density', async ({ page }, { project }) => {
  test.skip(isPhone(project.name), 'Only the table has columns');
  await openPage(page, '/');
  await expect(page.getByRole('columnheader', { name: 'Kind' })).toHaveCount(0);
  await page.locator('.ant-pro-table-list-toolbar-setting-item').getByRole('img', { name: 'setting' }).click();
  await page.locator('.ant-tree-treenode').filter({ hasText: 'Kind' }).getByRole('checkbox').click();
  await expect(page.getByRole('columnheader', { name: 'Kind' })).toBeVisible();
  await takeScreenshot(page, 'dashboard-columns');
  await page.reload();
  await expect(page.getByRole('columnheader', { name: 'Kind' })).toBeVisible();
  await page.locator('.ant-pro-table-list-toolbar-setting-item').getByRole('img', { name: 'setting' }).click();
  await page.getByText('Reset', { exact: true }).click();
  await expect(page.getByRole('columnheader', { name: 'Kind' })).toHaveCount(0);
  await page.locator('.ant-pro-table-list-toolbar-setting-item').getByRole('img', { name: 'column-height' }).click();
  await page.getByRole('menuitem', { name: 'Larger' }).click();
  await expect(page.locator('.ant-table-small')).toHaveCount(0);

  // Something unreadable must not take the page down.
  await page.evaluate(() => Object.keys(localStorage).forEach((key) => localStorage.setItem(key, '{')));
  await page.reload();
  await expect(page.getByRole('columnheader', { name: 'Identifier' })).toBeVisible();
});

test('has no table settings above the cards of a phone', async ({ page }, { project }) => {
  await openPage(page, '/');
  const settings = page.locator('.ant-pro-table-list-toolbar-setting-items');
  await expect(settings).toBeVisible({ visible: !isPhone(project.name) });
});

test('closes the menu of a phone when a page is chosen', async ({ page }, { project }) => {
  test.skip(!isPhone(project.name), 'On a computer the menu stays beside the page');
  await openPage(page, '/');
  const menu = page.locator('.ant-drawer').getByRole('menu').first();
  await page.getByRole('button', { name: 'Open the menu' }).tap();
  await menu.getByRole('menuitem', { name: 'Add a machine' }).tap();
  await expect(page.getByText('Do you already have the machine?')).toBeVisible();
  await expect(menu).toBeHidden();

  // A group opens in the menu and does not close it.
  await page.getByRole('button', { name: 'Open the menu' }).tap();
  await menu.getByRole('menuitem', { name: 'Settings' }).tap();
  await menu.getByRole('menuitem', { name: 'Backups' }).tap();
  await expect(page.getByRole('button', { name: 'Back up now' })).toBeVisible();
  await expect(menu).toBeHidden();
});

test('gives Tailwind the last word over Ant Design', async ({ page }) => {
  await openPage(page, '/');
  const layers = await page.evaluate(() => {
    const names = [...document.styleSheets].flatMap((sheet) =>
      [...sheet.cssRules].flatMap((rule) => {
        if (rule instanceof CSSLayerStatementRule) return [...rule.nameList];
        return rule instanceof CSSLayerBlockRule ? [rule.name] : [];
      }),
    );
    return [...new Set(names)].filter((name) =>
      ['theme', 'base', 'antd', 'antd-pro', 'components', 'utilities'].includes(name),
    );
  });
  expect(layers).toEqual(['theme', 'base', 'antd', 'antd-pro', 'components', 'utilities']);
});

test.describe('without scripts', () => {
  test.use({ javaScriptEnabled: false });

  // What the server sends has to look right by itself. Otherwise the page flashes while the scripts load.
  test('the page has its content and its styles', async ({ page }, { project }) => {
    await openPage(page, '/');
    const card = isPhone(project.name)
      ? page.getByRole('list', { name: 'Machines' }).locator('.ant-card').first()
      : page.locator('.ant-pro-card').first();
    await expect(card).toBeVisible();
    await expect(card).toHaveCSS('border-top-left-radius', '8px');
    await expect(page.getByText('atlas').locator('visible=true').first()).toBeVisible();
    if (isPhone(project.name)) {
      await expect(page.locator('.ant-pro-sider')).toBeHidden();
    }
  });
});

test('answers a page that does not exist', async ({ page }) => {
  const response = await openPage(page, '/there-is-no-such-page');
  expect(response?.status()).toBe(404);
  await expect(page.getByText('Page not found')).toBeVisible();
});
