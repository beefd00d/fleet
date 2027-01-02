import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { job, location, machine, role, scheduleRun } from '../../src/server/database/schema';
import { addPollHours, describePollRun, savePollHours, type PollHour } from '../../src/server/schedules/pollHours';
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
  await page.getByRole('radiogroup', { name: 'What to show' }).getByText('Jobs', { exact: true }).click();
  await expect(rows).toHaveCount(0);
  await expect(page.getByText('No runs in this period').filter({ visible: true })).toBeVisible();
});

/** Runs of some days, of which the quick check takes the most time in total and the setup the most each time. */
function addHistory(database: Database) {
  const primaryRole = database.select().from(role).where(eq(role.code, 'app')).get();
  const place = database.select().from(location).where(eq(location.code, 'nyc')).get();
  const machineIds = ['atlas', 'boreas', 'calypso', 'daphne', 'elektra'].map(
    (name) =>
      database
        .insert(machine)
        .values({ name, kind: 'vps', lifecycle: 'active', primaryRoleId: primaryRole?.id, locationId: place?.id })
        .returning()
        .get().id,
  );
  const now = Date.now();
  const hour = 60 * minute;
  const runs: (typeof scheduleRun.$inferInsert)[] = [];
  const add = (taskKey: string, machineIndex: number, hoursAgo: number, took: number, hasFailed = false) => {
    // The fifth one starts when one of the four before it has ended.
    const startedAt = new Date(now - hoursAgo * hour + (machineIndex === 4 ? 90_000 : machineIndex * 2000));
    const waited = machineIndex === 4 ? 20_000 + (hoursAgo % 7) * 3000 : 400;
    runs.push({
      taskKey,
      machineId: machineIds[machineIndex],
      dueAt: new Date(startedAt.getTime() - waited),
      startedAt,
      finishedAt: new Date(startedAt.getTime() + took),
      result: hasFailed ? 'failed' : 'succeeded',
      timings: { waited, ...(machineIndex === 4 && { waits: { limit: waited } }) },
    });
  };
  for (let hoursAgo = 1; hoursAgo < 20 * 24; hoursAgo += 1) {
    // Slower in the last two days.
    const took = (hoursAgo < 48 ? 50_000 : 22_000) + (hoursAgo % 5) * 2500;
    for (const index of machineIds.keys()) {
      add('quick_check', index, hoursAgo + 0.3, hoursAgo % 41 === 3 ? 65_000 : took, hoursAgo % 41 === 3);
      if (hoursAgo % 6 === 0) add('full_check', index, hoursAgo + 0.4, 70_000 + index * 3000);
      if (hoursAgo % 24 === 5) add('hardware_check', index, hoursAgo + 0.6, 8000);
      if (hoursAgo % 24 === 7) add('steal_read', index, hoursAgo + 0.2, 350);
    }
  }
  for (let start = 0; start < runs.length; start += 500) {
    database
      .insert(scheduleRun)
      .values(runs.slice(start, start + 500))
      .run();
  }
  // Three days of a poll every 30 seconds, slower since half a day.
  const pollHours = new Map<number, PollHour>();
  for (let at = now - 72 * hour; at < now; at += minute / 2) {
    const count = Math.round((now - at) / (minute / 2));
    const run = describePollRun({
      taskKey: 'pulse_read',
      startedAt: new Date(at),
      duration: (at > now - 12 * hour ? 900 : 300) + (count % 11) * 20,
      state: count % 500 === 7 ? 'failed' : 'succeeded',
    });
    const present = pollHours.get(run.hour.getTime());
    pollHours.set(run.hour.getTime(), present ? addPollHours(present, run) : run);
  }
  savePollHours(database, [...pollHours.values()]);
  for (const [index, type] of ['set_up_machine', 'install_updates', 'install_updates', 'fix_check'].entries()) {
    const startedAt = new Date(now - (6 + index / 20) * hour);
    database
      .insert(job)
      .values({
        type,
        machineId: machineIds[index],
        startedAt,
        status: index === 2 ? 'failed' : 'succeeded',
        queuedAt: new Date(startedAt.getTime() - index * minute),
        finishedAt: new Date(startedAt.getTime() + (type === 'set_up_machine' ? 14 : 5) * minute),
      })
      .run();
  }
}

test('draws which work takes time, how much runs at once and when one became slow', async ({ page, startOwnFleet }, {
  project,
}) => {
  const { address } = await startOwnFleet({ prepare: addHistory });
  await openPage(page, `${address}/settings/diagnostics`);
  const rows = isPhone(project.name)
    ? page.getByRole('list', { name: 'Diagnostics' }).getByRole('listitem')
    : page.locator('tbody tr.ant-table-row');
  const totals = page.getByRole('figure', { name: 'Where the time goes' });
  const typical = page.getByRole('figure', { name: 'Longest typical run' });
  await expect(totals).toContainText(/Most time: Quick check of public SSH and UFW, \d+ h \d+ min in 835 runs/);
  await expect(totals.getByRole('button').first()).toContainText('Quick check of public SSH and UFW');
  await expect(totals.getByRole('button').first()).toContainText('failed (');
  await expect(typical.getByRole('button').first()).toContainText('Set up the machine');
  await expect(typical.getByRole('button').first()).toContainText('only 1 run');

  const onMachines = page.getByRole('figure', { name: 'Scheduled tasks on machines' });
  await expect(onMachines.getByRole('img')).toHaveAccessibleName(
    /At most 4 at once, with a limit of 4\. The limit was reached for .+ of the time\. Up to \d+ tasks? waited for a free slot/,
  );
  await expect(onMachines.getByText('Limit 4', { exact: true })).toBeVisible();
  const jobs = page.getByRole('figure', { name: 'Jobs', exact: true });
  await expect(jobs.getByRole('img')).toHaveAccessibleName(
    /At most 2 at once, with a limit of 3\. The limit was never reached/,
  );
  await jobs.getByRole('slider').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(jobs.getByRole('slider')).toContainText('Limit: 3');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'diagnostics-graphs');

  await page.getByRole('radiogroup', { name: 'Period' }).getByText('24 hours').click();
  await expect(page).toHaveURL(/period=day/);
  await expect(totals).toContainText('in 115 runs');
  await expect(rows.filter({ hasText: 'Quick check' })).toContainText('115');
  await takeScreenshot(page, 'diagnostics-graphs-24-hours');
  await page.getByRole('radiogroup', { name: 'Period' }).getByText('30 days').click();
  await expect(page.getByText(/highest number at once within each 2 h/)).toBeVisible();
  await takeScreenshot(page, 'diagnostics-graphs-30-days');
  await page.getByRole('radiogroup', { name: 'Period' }).getByText('90 days').click();
  await expect(totals).toContainText('in 2,395 runs');
  await expect(page.getByText(/There are no records from before/)).toBeVisible();
  await takeScreenshot(page, 'diagnostics-graphs-90-days');
  await page.getByRole('button', { name: 'What these graphs leave out' }).click();
  await expect(page.getByText('An interrupted run counts only at its start.')).toBeVisible();
  await expectReadableText(page);
  await page.keyboard.press('Escape');
  await page.mouse.move(0, 0);
  await expect(page.getByText('An interrupted run counts only at its start.')).toBeHidden();

  await typical.getByRole('button', { name: 'Set up the machine' }).click();
  await expect(page).toHaveURL(/view=jobs/);
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Set up the machine');
  await typical.getByRole('button', { name: 'Set up the machine' }).click();
  await expect(rows).toHaveCount(3);
  await totals.getByRole('button', { name: 'Quick check' }).click();
  await expect(totals.getByRole('button', { name: 'Quick check' })).toHaveAttribute('aria-pressed', 'true');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Quick check');

  await page.getByRole('radiogroup', { name: 'Period' }).getByText('7 days').click();
  await rows.getByRole('button', { name: 'Quick check' }).click();
  const runs = page.getByRole('dialog').getByRole('figure', { name: 'Duration over time' });
  await expect(runs.getByRole('img')).toHaveAccessibleName(/835 finished runs, 2\d failed\. Slowest: 1 min 5 s on /);
  await expect(runs).toContainText('Too many runs to show them all');
  await expect(runs.locator('.border-error').nth(1)).toBeVisible();
  await expect(runs).toContainText('Wait before start (seconds)');
  await runs.getByRole('slider').focus();
  await page.keyboard.press('End');
  await expect(runs.getByRole('slider')).toContainText(/Took |Waited /);
  await expectReadableText(page);
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'diagnostics-runs-graph');
});

test('shows the hours of a poll, and the old numbers while it reads another period', async ({ page, startOwnFleet }, {
  project,
}) => {
  const { address } = await startOwnFleet({ prepare: addHistory });
  await openPage(page, `${address}/settings/diagnostics`);
  const totals = page.getByRole('figure', { name: 'Where the time goes' });
  const typical = page.getByRole('figure', { name: 'Longest typical run' });
  await expect(totals.getByRole('button', { name: 'Read Pulse' })).toContainText('8,640 runs');
  await expect(typical.getByRole('button', { name: 'Read Pulse' })).toContainText('≈');
  await expect(
    page.getByText(/Frequent polls, such as Read Pulse and Read Tailscale, are counted since/),
  ).toBeVisible();

  let letThrough = () => undefined as void;
  const gate = new Promise<void>((resolve) => (letThrough = resolve));
  await page.route('**/_serverFn/**', async (route) => {
    await gate;
    await route.continue();
  });
  await page.getByRole('radiogroup', { name: 'Period' }).getByText('24 hours').click();
  await expect(page.locator('.ant-spin-spinning').first()).toBeVisible();
  await expect(page.getByRole('radio', { name: '24 hours' })).toBeChecked();
  await expect(totals).toContainText('in 835 runs');
  letThrough();
  await expect(totals).toContainText('in 115 runs');
  await expect(page.locator('.ant-spin-spinning')).toHaveCount(0);

  await page.getByRole('radiogroup', { name: 'Period' }).getByText('7 days').click();
  await totals.getByRole('button', { name: 'Read Pulse' }).click();
  const rows = isPhone(project.name)
    ? page.getByRole('list', { name: 'Diagnostics' }).getByRole('listitem')
    : page.locator('tbody tr.ant-table-row');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('≈');
  await rows.getByRole('button', { name: 'Read Pulse' }).click();
  const drawer = page.getByRole('dialog');
  const hours = drawer.getByRole('figure', { name: 'Duration over time' });
  await expect(hours.getByRole('img')).toHaveAccessibleName(
    /8,640 runs, 1\d failed\. Slowest: 1\.1 s within 1 h from /,
  );
  await expect(hours).toContainText('no list of runs');
  await expect(drawer.getByRole('list', { name: 'Runs' })).toHaveCount(0);
  await hours.getByRole('slider').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(hours.getByRole('slider')).toContainText(/Median ≈ /);
  await expectReadableText(page);
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'diagnostics-poll-graph');
});

test('does not come back when the owner leaves while it reads', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addHistory });
  await openPage(page, `${address}/settings/diagnostics`);
  let isLeaving = false;
  let answerPeriod = () => undefined as void;
  let answerPage = () => undefined as void;
  const periodGate = new Promise<void>((resolve) => (answerPeriod = resolve));
  const pageGate = new Promise<void>((resolve) => (answerPage = resolve));
  await page.route('**/_serverFn/**', async (route) => {
    await (isLeaving ? pageGate : periodGate);
    await route.continue();
  });
  await page.getByRole('radiogroup', { name: 'Period' }).getByText('90 days').click();
  await expect(page.locator('.ant-spin-spinning').first()).toBeVisible();
  isLeaving = true;
  const asked = page.waitForRequest('**/_serverFn/**');
  await page.locator('.ant-pro-page-container').getByRole('link', { name: 'Settings > General' }).first().click();
  await asked;
  const answered = page.waitForResponse('**/_serverFn/**');
  answerPeriod();
  await answered;
  await page.waitForTimeout(500);
  answerPage();
  await expect(page).toHaveURL(`${address}/settings/general`);
  await expect(page.getByRole('figure', { name: 'Where the time goes' })).toHaveCount(0);
  await expect(page).toHaveURL(`${address}/settings/general`);
});

test.describe('when another period cannot be read', () => {
  const unavailable = 503;
  test.use({ expectedStatuses: [unavailable] });

  test('says so and keeps the numbers that it shows', async ({ page, startOwnFleet }) => {
    const { address } = await startOwnFleet({ prepare: addHistory });
    await openPage(page, `${address}/settings/diagnostics`);
    const totals = page.getByRole('figure', { name: 'Where the time goes' });
    const choosePeriod = (name: string) =>
      page.getByRole('radiogroup', { name: 'Period' }).getByText(name, { exact: true }).click();
    await page.route('**/_serverFn/**', (route) =>
      route.fulfill({ status: unavailable, contentType: 'text/plain; charset=utf-8', body: 'Not now' }),
    );
    await choosePeriod('24 hours');
    await expect(page.locator('.ant-message-error')).toBeVisible();
    await expect(page.getByRole('radio', { name: '7 days' })).toBeChecked();
    await expect(totals).toContainText('in 835 runs');
    await expect(page.locator('.ant-spin-spinning')).toHaveCount(0);
    await takeScreenshot(page, 'diagnostics-toast');

    await page.unroute('**/_serverFn/**');
    await choosePeriod('24 hours');
    await expect(totals).toContainText('in 115 runs');
    await expect(page).toHaveURL(/period=day/);
  });
});

test('says so when there is nothing to draw', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet();
  await openPage(page, `${address}/settings/diagnostics?period=day`);
  await expect(page.getByText('No finished runs in this period').filter({ visible: true })).toBeVisible();
  await expect(page.getByText('No successful runs in this period').filter({ visible: true })).toBeVisible();
  await expectNoSidewaysScrolling(page);
});
