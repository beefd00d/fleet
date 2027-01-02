import { eq } from 'drizzle-orm';
import type { Page } from '@playwright/test';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { location, machine, role, schedule, scheduleRun, setting, taskRequest } from '../../src/server/database/schema';
import { addMissingSchedules, readSchedule } from '../../src/server/schedules/schedules';
import { databaseFileIn } from '../../src/server/settings';
import { describeTimezone, fleetTaskKeys, machineTaskKeys, taskDefinitions, type TaskKey } from '../../src/shared';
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

// Nothing may follow the timezone of the process.
const environment = { TZ: 'Asia/Tokyo', FLEET_TIMEZONE: 'America/Chicago' };
const machineName = 'atlas';

/** As the worker does at its start, with one machine that it checks. */
function prepare(database: Database) {
  addMissingSchedules(database);
  // It has no summer time, so the times are the same whenever the tests run: an hour before those of winter in Chicago.
  database
    .insert(setting)
    .values({ key: 'timezone', value: { timezone: 'America/Phoenix' } })
    .run();
  const primaryRoleId = database.select().from(role).where(eq(role.code, 'app')).get()?.id ?? null;
  const locationId = database.select().from(location).where(eq(location.code, 'nyc')).get()?.id ?? null;
  database
    .insert(machine)
    .values({ name: machineName, kind: 'vps', lifecycle: 'active', manageLevel: 'manage', primaryRoleId, locationId })
    .run();
}

async function chooseRepeat(page: Page, entry: string) {
  await page.getByRole('dialog').getByLabel('How often').click();
  await pick(page, entry);
}

test('a schedule is changed after a look at the next runs, and reset', async ({ page, startOwnFleet }) => {
  const { address, dataDirectory } = await startOwnFleet({ prepare, environment });
  await openPage(page, `${address}/settings/schedules`);
  const summary = page.getByTestId('schedule-daily_summary');
  await expect(summary.getByText('Daily, at 07:00')).toBeVisible();
  await expect(summary.getByRole('listitem')).toHaveCount(3);
  await expect(summary.getByRole('listitem').first()).toContainText('7:00 AM');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'schedules');

  await summary.getByRole('button', { name: 'Change' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Once a day is enough')).toBeVisible();
  await chooseRepeat(page, 'Cron expression');
  await dialog.getByLabel('Cron expression').fill('0 8,20 * * *');
  await expect(dialog.getByRole('alert').getByText('At most daily')).toBeVisible();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.ant-message').getByText('At most daily')).toBeVisible();
  await chooseRepeat(page, 'Weekly, on a set day');
  await dialog.getByLabel('Day of the week').click();
  await pick(page, 'Friday');
  await dialog.getByLabel('At', { exact: true }).fill('09:30');
  await expect(dialog.getByTestId('next-runs').getByRole('listitem')).toHaveCount(3);
  await expect(dialog.getByTestId('next-runs').getByRole('listitem').first()).toContainText('9:30 AM');
  await takeScreenshot(page, 'schedule-form');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(summary.getByText('Weekly, on Friday, at 09:30')).toBeVisible();

  const database = openDatabase(databaseFileIn(dataDirectory));
  const saved = database.select().from(schedule).where(eq(schedule.taskKey, 'daily_summary')).get();
  database.$client.close();
  expect(saved).toMatchObject({ cronExpression: '30 16 * * 5', intervalSeconds: null, enabled: true });

  await summary.getByRole('button', { name: 'Reset to default' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Reset' }).click();
  await expect(summary.getByText('Daily, at 07:00')).toBeVisible();
  await expect(summary.getByRole('button', { name: 'Reset to default' })).toHaveCount(0);
});

test('switching a check off warns first and leaves a notice', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare, environment });
  const warning = 'Fleet does not notice when the setup of the machine changes';
  await openPage(page, `${address}/settings/schedules`);
  await page.getByTestId('schedule-full_check').getByRole('button', { name: 'Change' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('switch', { name: 'On' }).click();
  await expect(dialog.getByText(warning)).toBeVisible();
  await dialog.getByRole('button', { name: 'Turn off' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Something important is turned off')).toBeVisible();
  const check = page.getByTestId('schedule-full_check');
  await expect(check.getByText('Off', { exact: true })).toHaveClass(/ant-tag-warning/);
  const withoutWarning = page.getByTestId('schedule-restart_window').getByText('Off', { exact: true });
  await expect(withoutWarning).not.toHaveClass(/ant-tag-warning/);
  await expect(check.getByText('Every 6 hours')).toHaveClass('text-text-secondary');
  await expect(check.getByText('None, because it is off')).toBeVisible();
  await expectReadableText(page);
  await takeScreenshot(page, 'schedules-one-off');
  await openPage(page, address);
  await expect(page.getByText(warning)).toBeVisible();
  await takeScreenshot(page, 'schedule-off');
  await page.getByRole('link', { name: 'Full setup check' }).click();
  await page.getByTestId('schedule-full_check').getByRole('button', { name: 'Reset to default' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Reset' }).click();
  await expect(page.getByText('Something important is turned off')).toHaveCount(0);
});

test('a machine has a schedule of its own, and a task runs when asked', async ({ page, startOwnFleet }) => {
  const { address, dataDirectory } = await startOwnFleet({ prepare, environment });
  await openPage(page, address);
  await page.getByRole('link', { name: machineName }).locator('visible=true').first().click();
  await page.getByRole('tab', { name: 'Schedules' }).click();
  const check = page.getByTestId('schedule-full_check');
  await expect(check.getByText('Every 6 hours')).toBeVisible();
  await expect(check.getByText('Own schedule')).toHaveCount(0);
  await check.getByRole('button', { name: 'Change' }).click();
  await chooseRepeat(page, 'Daily, at a set time');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('From').fill('02:00');
  await dialog.getByLabel('Until (optional)').fill('05:00');
  await expect(dialog.getByTestId('next-runs').getByRole('listitem').first()).toContainText(/[2-4]:\d\d AM/);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(check.getByText('Daily, between 02:00 and 05:00')).toBeVisible();
  await expect(check.getByText('Own schedule')).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'machine-schedules');

  await check.getByRole('button', { name: 'Run now' }).click();
  await expect(check.getByText('As soon as possible')).toBeVisible();
  const database = openDatabase(databaseFileIn(dataDirectory));
  expect(database.select().from(taskRequest).all()).toMatchObject([
    { taskKey: 'full_check', actor: 'owner@example.dev' },
  ]);
  // As the worker does when it starts the task.
  database.delete(taskRequest).run();
  database.$client.close();
  await expect(check.getByText('As soon as possible')).toHaveCount(0);

  await openPage(page, `${address}/settings/schedules`);
  await page.getByTestId('schedule-full_check').getByRole('link', { name: machineName }).click();
  await check.getByRole('button', { name: 'Reset to default' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Reset' }).click();
  await expect(check.getByText('Every 6 hours')).toBeVisible();
});

const shownState = (database: Database, taskKey: TaskKey, machineId: string | null = null) =>
  readSchedule(database, taskKey, machineId).enabled ? 'On' : 'Off';

/** Every card says in its title whether the task is on, for the eye and in the name of its entry. */
async function expectStates(page: Page, states: [TaskKey, string][]) {
  await expect(page.getByTestId(/^schedule-/)).toHaveCount(states.length);
  for (const [taskKey, state] of states) {
    const title = page.getByTestId(`schedule-${taskKey}`).locator('.ant-card-head-title');
    await expect(title.getByText(state, { exact: true })).toBeVisible();
    const name = `${taskDefinitions[taskKey].title}, ${state}`;
    await expect(page.getByRole('listitem', { name, exact: true })).toBeVisible();
  }
}

/** Opens what the guide says about a task with the keyboard, and closes it again. */
async function expectDocumentation(page: Page, taskKey: TaskKey) {
  const { title } = taskDefinitions[taskKey];
  const button = page.getByTestId(`schedule-${taskKey}`).getByRole('button', { name: `About ${title}`, exact: true });
  await button.press('Enter');
  const guide = page.getByRole('dialog', { name: 'Scheduled tasks' });
  const heading = guide.getByRole('heading', { name: title, exact: true });
  await expect(heading).toBeInViewport();
  await expect.poll(async () => (await heading.boundingBox())?.y).toBeLessThan(150);
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, `schedule-guide-${taskKey}`);
  await page.keyboard.press('Escape');
  await expect(guide).toBeHidden();
  await expect(button).toBeFocused();
}

test('each card says whether its task is on, and opens what the guide says about it', async ({ page, startOwnFleet }, {
  project,
}) => {
  const { address, dataDirectory } = await startOwnFleet({
    environment,
    prepare: (database) => {
      prepare(database);
      database.update(schedule).set({ enabled: false }).where(eq(schedule.taskKey, 'benchmark')).run();
      const machineId = database.select().from(machine).get()?.id;
      const { first } = taskDefinitions.quick_check;
      database
        .insert(schedule)
        .values({ ...first, taskKey: 'quick_check', machineId, intervalSeconds: 7200, enabled: false })
        .run();
    },
  });
  const database = openDatabase(databaseFileIn(dataDirectory));
  const machineId = database.select().from(machine).get()?.id ?? '';
  const defaults = [...fleetTaskKeys, ...machineTaskKeys].map((key): [TaskKey, string] => [
    key,
    shownState(database, key),
  ]);
  // Fleet has no login on this machine, so it can change nothing there.
  const ofMachine = machineTaskKeys
    .filter((key) => {
      const { isKeptByMachine, needsWindow, runsOn } = taskDefinitions[key];
      return !isKeptByMachine && !needsWindow && runsOn === undefined;
    })
    .map((key): [TaskKey, string] => [key, shownState(database, key, machineId)]);
  database.$client.close();

  await openPage(page, `${address}/settings/schedules`);
  await expectStates(page, defaults);
  for (const key of ['fleet_backup', 'pulse_read', 'full_check'] as const) await expectDocumentation(page, key);
  if (isPhone(project.name)) {
    const smallestTarget = 44;
    const box = await page
      .getByRole('button', { name: /^About / })
      .first()
      .boundingBox();
    expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(smallestTarget);
  }

  await openPage(page, `${address}/machines/${machineId}?tab=schedules`);
  await expectStates(page, ofMachine);
  await expect(page.getByTestId('schedule-quick_check').getByText('Every 2 hours')).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectReadableText(page);
  await expectDocumentation(page, 'quick_check');
});

test('a task that Fleet always skips on a machine says so on its card', async ({ page, startOwnFleet }) => {
  const { address, dataDirectory } = await startOwnFleet({
    environment,
    prepare: (database) => {
      prepare(database);
      database.update(machine).set({ isCentral: true }).run();
    },
  });
  const database = openDatabase(databaseFileIn(dataDirectory));
  const machineId = database.select().from(machine).get()?.id ?? '';
  database.$client.close();
  await openPage(page, `${address}/machines/${machineId}?tab=schedules`);
  const skipped: TaskKey[] = ['disk_test_short', 'disk_test_long', 'benchmark', 'steal_read'];
  const ofMachine = machineTaskKeys.filter((key) => {
    const { isKeptByMachine, needsWindow, runsOn } = taskDefinitions[key];
    return !isKeptByMachine && !needsWindow && runsOn === undefined;
  });
  await expectStates(
    page,
    ofMachine.map((key) => [key, skipped.includes(key) ? 'Not on this machine' : 'On']),
  );
  const benchmark = page.getByTestId('schedule-benchmark');
  await expect(benchmark.getByText('a benchmark would slow down Fleet itself')).toBeVisible();
  await expect(benchmark.getByText('Next runs')).toHaveCount(0);
  await expect(benchmark.getByRole('button', { name: /^(Change|Run now)$/ })).toHaveCount(0);
  await page.getByTestId('schedule-disk_test_short').getByRole('link', { name: 'Hardware' }).click();
  await expect(page).toHaveURL(/tab=hardware/);
  await openPage(page, `${address}/machines/${machineId}?tab=schedules`);
  await expectNoSidewaysScrolling(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'schedules-not-on-this-machine');
  await openPage(page, `${address}/settings/schedules`);
  await expect(benchmark.getByText('None, because no machine uses this schedule')).toBeVisible();
});

test('the restart window needs a beginning and an end, and nobody starts it by hand', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet({ prepare, environment });
  await openPage(page, `${address}/settings/schedules`);
  const card = page.getByTestId('schedule-restart_window');
  await expect(card.getByText('Off', { exact: true })).toBeVisible();
  await expect(card.getByText('Weekly, on Sunday, between 02:00 and 04:00')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Run now' })).toHaveCount(0);
  await card.getByRole('button', { name: 'Change' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('switch', { name: 'On' }).click();
  await dialog.getByLabel('From').fill('23:00');
  await dialog.getByLabel('Until').fill('');
  await expect(dialog.getByRole('alert')).toContainText('when the window starts and ends');
  await dialog.getByLabel('Until').fill('01:00');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await takeScreenshot(page, 'schedule-restart-window');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(card.getByText('Weekly, on Sunday, between 23:00 and 01:00')).toBeVisible();
});

test.describe('on a device in another timezone', () => {
  test.use({ timezoneId: 'Asia/Calcutta' });

  test('the timezone changes at once how times are shown, and no run', async ({ page, startOwnFleet }) => {
    const startedAt = new Date(Date.now() - 3_600_000);
    const { address, dataDirectory } = await startOwnFleet({
      environment,
      prepare: (database) => {
        prepare(database);
        const run = { dueAt: startedAt, startedAt, result: 'succeeded' } as const;
        database
          .insert(scheduleRun)
          .values({ taskKey: 'fleet_release_check', ...run })
          .run();
      },
    });
    const database = openDatabase(databaseFileIn(dataDirectory));
    const rows = () => database.select().from(schedule).all();
    const before = rows();
    const textOf = (moment: Date, timeZone: string) =>
      new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone })
        .format(moment)
        .replace(/\s/g, ' ');
    // At 14:00 UTC, which is 07:00 in Phoenix.
    const nextSummary = new Date();
    nextSummary.setUTCHours(14, 0, 0, 0);
    if (nextSummary.getTime() <= Date.now()) nextSummary.setUTCDate(nextSummary.getUTCDate() + 1);
    const nextRelease = new Date(startedAt.getTime() + 86_400_000);
    const releases = page.getByTestId('schedule-fleet_release_check');
    const summary = page.getByTestId('schedule-daily_summary');
    const expectTimesIn = async (timeZone: string) => {
      await openPage(page, `${address}/settings/schedules`);
      await expect(page.getByText('The times below are shown in')).toContainText(describeTimezone(timeZone));
      const time = new Intl.DateTimeFormat('en-GB', { timeStyle: 'short', timeZone }).format(nextSummary);
      await expect(summary.getByText(`Daily, at ${time}`)).toBeVisible();
      await expect(summary.getByRole('listitem').first()).toContainText(textOf(nextSummary, timeZone));
      await expect(releases.getByText(textOf(startedAt, timeZone))).toBeVisible();
      await expect(releases.getByRole('listitem').first()).toContainText(textOf(nextRelease, timeZone));
      expect(rows()).toEqual(before);
      await expectNoSidewaysScrolling(page);
      await page.locator('main').getByRole('link', { name: 'Settings > General' }).click();
      await expect(page).toHaveURL(`${address}/settings/general`);
      await expect(line).toContainText(describeTimezone(timeZone));
    };
    const line = page.getByTestId('timezone');
    const choice = line.getByRole('combobox', { name: 'Timezone' });
    await expectTimesIn('America/Phoenix');
    await expect(line).toContainText('America/Phoenix (UTC−07:00)');
    await expect(line.getByText('This device is set to Asia/Kolkata')).toBeVisible();
    await expect(line.getByRole('button', { name: 'Save' })).toHaveCount(0);
    await expectNoSidewaysScrolling(page);
    await expectReadableText(page);
    await takeScreenshot(page, 'timezone');

    await line.getByRole('button', { name: 'Use it' }).click();
    await expect(page.getByText('Times are now shown in Asia/Kolkata')).toBeVisible();
    await expect(line).toContainText('Asia/Kolkata (UTC+05:30)');
    await expect(line.getByText('This device is set to')).toHaveCount(0);
    await expectTimesIn('Asia/Kolkata');

    await choice.click();
    const entries = page.locator('.ant-select-dropdown').locator('.ant-select-item');
    await expect(entries.nth(0)).toHaveText('United States');
    await expect(entries.nth(1)).toHaveText(describeTimezone('America/New_York'));
    await expectNoSidewaysScrolling(page);
    await takeScreenshot(page, 'timezone-list');
    await choice.fill('utc+5:45');
    await expect(entries.filter({ hasText: 'Asia/Kathmandu (UTC+05:45)' })).toBeVisible();
    await choice.fill('new york');
    await pick(page, describeTimezone('America/New_York'));
    await expect(page.getByText('Times are now shown in America/New_York')).toBeVisible();
    await expectTimesIn('America/New_York');
    // Also in a window that says where the timezone is chosen.
    await openPage(page, `${address}/settings/schedules`);
    await summary.getByRole('button', { name: 'Change' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('link', { name: 'Settings > General' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(`${address}/settings/general`);
    database.$client.close();
  });
});
