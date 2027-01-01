import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { location, machine, role, scheduleRun } from '../../src/server/database/schema';
import type { RunTimings } from '../../src/shared';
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

const minute = 60_000;

function addRuns(database: Database) {
  const primaryRole = database.select().from(role).where(eq(role.code, 'app')).get();
  const place = database.select().from(location).where(eq(location.code, 'nyc')).get();
  const add = (machineId: string, minutesAgo: number, took: number, timings: RunTimings) => {
    const startedAt = new Date(Date.now() - minutesAgo * minute);
    database
      .insert(scheduleRun)
      .values({
        taskKey: 'full_check',
        machineId,
        dueAt: new Date(startedAt.getTime() - 5000),
        startedAt,
        finishedAt: new Date(startedAt.getTime() + took),
        result: 'succeeded',
        timings,
      })
      .run();
  };
  for (const [index, name] of ['atlas', 'boreas'].entries()) {
    const { id } = database
      .insert(machine)
      .values({ name, kind: 'vps', lifecycle: 'active', primaryRoleId: primaryRole?.id, locationId: place?.id })
      .returning()
      .get();
    const reads = [{ machineId: id, login: 900, program: 2100, save: 8, answerBytes: 32_000 }];
    add(id, 60 + index, 3000 + index * 4000, { waited: 5000, waits: { limit: 5000 }, reads });
  }
}

test('shows how long tasks took and waited, for each machine and run by run', async ({ page, startOwnFleet }, {
  project,
}) => {
  const { address } = await startOwnFleet({ prepare: addRuns });
  await openPage(page, `${address}/settings/diagnostics`);
  const rows = isPhone(project.name)
    ? page.getByRole('list', { name: 'Diagnostics' }).getByRole('listitem')
    : page.locator('tbody tr.ant-table-row');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Full setup check');

  await page.getByRole('switch', { name: 'One row per machine' }).click();
  await expect(rows).toHaveCount(2);
  if (isPhone(project.name)) {
    await page.getByRole('combobox', { name: 'Sort' }).click();
    await pick(page, 'Slowest first');
  } else {
    const slowest = page.getByRole('columnheader', { name: 'Slowest' }).first();
    await slowest.click();
    await expect(rows.first()).toContainText('atlas');
    await slowest.click();
  }
  await expect(rows.first()).toContainText('boreas');
  await expect(rows.first()).toContainText('7.0 s');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'diagnostics');

  await rows.first().getByRole('button', { name: 'Full setup check' }).click();
  const runs = page.getByRole('dialog');
  await expect(runs).toContainText('Took 7.0 s, waited 5.0 s');
  await expect(runs).toContainText('Other machines were using all slots: 5.0 s');
  await expect(runs).toContainText('login 900 ms, reading 2.1 s, saving 8 ms, answer 32.0 kB');
  await expectReadableText(page);
  await takeScreenshot(page, 'diagnostics-runs');
  await page.keyboard.press('Escape');

  await page.getByRole('combobox', { name: 'Machine' }).click();
  await pick(page, 'atlas');
  await expect(rows).toHaveCount(1);
  await expect(page).toHaveURL(/machine=/);
  await page.reload({ waitUntil: 'networkidle' });
  await expect(rows).toHaveCount(1);
  await page.getByText('Jobs', { exact: true }).click();
  await expect(rows).toHaveCount(0);
  await expect(page.getByText('No runs in this period').filter({ visible: true })).toBeVisible();
});

test('changes how much Fleet does at the same time', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet();
  await openPage(page, `${address}/settings/diagnostics`);
  const machines = page.getByRole('textbox', { name: 'Machines at the same time' });
  await expect(machines).toHaveValue('4');
  await machines.fill('8');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Saved. It takes effect immediately, without a restart')).toBeVisible();
  await page.reload({ waitUntil: 'networkidle' });
  await expect(machines).toHaveValue('8');
  const jobs = page.getByRole('textbox', { name: 'Jobs at the same time' });
  await expect(jobs).toHaveValue('3');

  await machines.fill('11');
  await jobs.fill('9');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Enter a number from 1 to 10')).toBeVisible();
  await expect(page.getByText('Enter a number from 2 to 4')).toBeVisible();
  await expect(machines).toHaveValue('11');
  await page.reload({ waitUntil: 'networkidle' });
  await expect(machines).toHaveValue('8');
});
