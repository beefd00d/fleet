import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { machine, sshAccess, updateState } from '../../src/server/database/schema';
import type { WaitingPackage } from '../../src/shared';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  expectReadableText,
  isPhone,
  openPage,
  pick,
  takeScreenshot,
  test,
} from './helpers';
import { addManyMachines } from './manyMachines';

const day = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * day);
const measuredLoads = 5;
const answerMilliseconds = 500;

/** Updates in every state, by turns. Every 7th machine is a draft, and every 11th was never looked at. */
function addUpdates(database: Database) {
  addManyMachines(database, 117);
  const states: Partial<typeof updateState.$inferInsert>[] = [
    {},
    { otherCount: 11 },
    { securityCount: 2, otherCount: 3 },
    { securityCount: 4, packages: makePackages(40) },
    { restartNeeded: true, restartNeededSince: daysAgo(9) },
    { listsRefreshedAt: daysAgo(5) },
    { supportEnds: '2025-05-31' },
    { lastAutoResult: 'failed', lastAutoSuccessAt: daysAgo(6) },
  ];
  const active = database.select().from(machine).where(eq(machine.lifecycle, 'active')).all();
  active.forEach(({ id }, index) => {
    database.update(machine).set({ manageLevel: 'manage' }).where(eq(machine.id, id)).run();
    const access = { host: '100.64.0.9', port: 5822, username: 'alex', method: 'fleet_key' } as const;
    database
      .insert(sshAccess)
      .values({ machineId: id, ...access, hostKey: 'ssh-ed25519 AAAAexample', status: 'working' })
      .run();
    if (index % 11 === 10) return;
    database
      .insert(updateState)
      .values({
        machineId: id,
        securityCount: 0,
        otherCount: 0,
        packages: makePackages(1),
        restartNeeded: false,
        listsRefreshedAt: daysAgo(0.4),
        lastAutoRunAt: daysAgo(0.4),
        lastAutoResult: 'succeeded',
        lastAutoSuccessAt: daysAgo(0.4),
        supportEnds: '2029-05-31',
        checkedAt: daysAgo(0.1),
        ...states[index % states.length],
      })
      .run();
  });
}

/** As many as a server has that nobody updated for some weeks. */
const makePackages = (days: number): WaitingPackage[] =>
  Array.from({ length: 60 }, (_, index) => ({
    name: `library-${index}`,
    installed: '1.0.0-1ubuntu1',
    available: '1.0.0-1ubuntu2',
    isSecurity: days > 1 && index < 4,
    firstSeenAt: daysAgo(days).toISOString(),
  }));

test('lists all machines by urgency, and leads to the tab of one', async ({ page, startOwnFleet }, { project }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addUpdates });
  const isCards = isPhone(project.name);
  const rows = isCards
    ? page.getByRole('list', { name: 'Updates of machines' }).getByRole('listitem')
    : page.locator('tbody tr.ant-table-row');

  // From the count on the dashboard.
  await openPage(page, address);
  const count = page.getByText(/^Security updates: wait on \d+ of 101 machines, not known for \d+$/);
  const counted = Number(/wait on (\d+)/.exec((await count.textContent()) ?? '')?.[1]);
  await takeScreenshot(page, 'dashboard-updates');
  await count.getByRole('link', { name: 'Security updates' }).click();
  await expect(page).toHaveURL(/\/updates\?show=security$/);
  await expect(rows).toHaveCount(counted);
  await expect(rows.first()).toContainText('Security updates wait for over 30 days');

  await page.getByRole('combobox', { name: 'Show' }).click();
  await pick(page, `Not known what waits (${await countOption(page, 'Not known what waits')})`);
  await expect(page).toHaveURL(/show=unknown/);
  await page.reload({ waitUntil: 'networkidle' });
  await expect(rows.first()).toContainText('Unknown');
  await expect(rows.filter({ hasText: 'None' })).toHaveCount(0);

  await openPage(page, `${address}/updates`);
  await expect(rows).toHaveCount(101);
  await expect(rows.first()).toContainText('Critical');
  await expect(rows.first()).toContainText('Schedule not applied yet');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'updates');

  if (isCards) {
    await page.getByRole('combobox', { name: 'Sort' }).click();
    await pick(page, 'By name');
  } else {
    await page.getByRole('columnheader', { name: 'Machine' }).click();
  }
  await expect(rows.first()).toContainText('machine-01');
  await rows.first().getByRole('link').click();
  await expect(page).toHaveURL(/\/machines\/.+tab=updates/);
  await expect(page.getByRole('region', { name: 'Waiting updates' })).toBeVisible();
});

/** The number behind an entry of the filter. */
async function countOption(page: Page, label: string) {
  const title = await page.locator('.ant-select-item-option', { hasText: label }).getAttribute('title');
  return /\((\d+)\)$/.exec(title ?? '')?.[1];
}

test('answers in under 500 ms with 100 machines', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addUpdates });
  await openPage(page, `${address}/updates`);
  const milliseconds: number[] = [];
  for (let attempt = 1; attempt <= measuredLoads; attempt++) {
    const startedAt = performance.now();
    const answer = await page.request.get(`${address}/updates`);
    expect(await answer.text()).toContain('machine-100');
    milliseconds.push(Math.round(performance.now() - startedAt));
  }
  test.info().annotations.push({ type: 'milliseconds', description: milliseconds.join(', ') });
  console.log(`milliseconds: ${milliseconds.join(', ')}`);
  expect(Math.min(...milliseconds)).toBeLessThan(answerMilliseconds);
});
