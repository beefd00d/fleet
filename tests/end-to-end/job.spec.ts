import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { job, jobStep, location, machine, machineAddress, role } from '../../src/server/database/schema';
import { jobStepKeys } from '../../src/shared';
import { skipped, StepFailure } from '../../src/worker/jobContext';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  takeScreenshot,
  test,
} from './helpers';
import { addFleetKeys, done, showHostKey, work } from './playWorker';

const password = 'correct horse';

function addNewMachine(database: Database) {
  const [primaryRole] = database.select().from(role).where(eq(role.code, 'app')).all();
  const [place] = database.select().from(location).where(eq(location.code, 'nyc')).all();
  if (!primaryRole || !place) throw new Error('The first roles and locations are missing');
  const { id: machineId } = database
    .insert(machine)
    .values({ name: 'copper', kind: 'vps', lifecycle: 'draft', primaryRoleId: primaryRole.id, locationId: place.id })
    .returning()
    .get();
  const seenAt = new Date();
  database
    .insert(machineAddress)
    .values({
      machineId,
      address: '192.0.2.20',
      family: 'ipv4',
      scope: 'public',
      source: 'entered',
      isPrimary: true,
      firstSeenAt: seenAt,
      lastSeenAt: seenAt,
    })
    .run();
  addFleetKeys(database);
}

const allDone = Object.fromEntries(jobStepKeys.set_up_machine.map((key) => [key, done]));

test('sets up a machine and follows the job', async ({ page, startOwnFleet, hasTouch }) => {
  const { address, dataDirectory } = await startOwnFleet({ installer: true, prepare: addNewMachine });
  await openPage(page, address);
  await page.getByRole('link', { name: 'copper', exact: true }).locator('visible=true').click();
  await page.getByRole('button', { name: 'Set up' }).click();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Waiting for its turn')).toBeVisible();
  await work(dataDirectory, { read_host_key: showHostKey() });
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Logging in to 192.0.2.20 as root')).toBeVisible();
  await work(dataDirectory, { test_login: done });
  await page.getByRole('button', { name: 'Set up copper' }).click();

  await expect(page).toHaveURL(/\/jobs\//);
  await expect(page.getByText('Waiting for its turn')).toBeVisible();
  let finish = () => {};
  const isFinished = new Promise<void>((resolve) => (finish = resolve));
  const working = work(dataDirectory, {
    ...allDone,
    dns: () => Promise.resolve(skipped('Fleet has no access to your domain yet')),
    base: async ({ log }) => {
      log('changed  base : Set the hostname');
      await isFinished;
      log(`ok       base : ${'a long line '.repeat(30)}`);
      throw new StepFailure('Install: No space left');
    },
  });
  await expect(page.getByText('changed base : Set the hostname')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancel the job' })).toBeVisible();
  await expect(page.getByText('Fleet has no access to your domain yet')).toBeVisible();
  finish();
  await working;
  await expect(page.getByText('a long line').first()).toBeVisible();
  await expect(page.getByText('Install: No space left').first()).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'job-failed');

  // The setup had not got as far as a login of its own, so the page asks for one.
  await page.getByRole('button', { name: 'Run again' }).click();
  const question = page.getByRole('dialog', { name: 'Log in again' });
  await question.getByRole('button', { name: 'Run again' }).click();
  await expect(question).toBeHidden();
  await page.getByRole('button', { name: 'Cancel the job' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Cancel the job' }).click();
  await expect(page.locator('.ant-page-header').getByText('Cancelled')).toBeVisible();

  await page.getByRole('link', { name: 'copper' }).click();
  // On a phone this tab is half outside the row, which must not scroll away under the finger.
  const jobsTab = page.getByRole('tab', { name: 'Jobs' });
  await (hasTouch ? jobsTab.tap() : jobsTab.click());
  await expect(page.getByRole('tabpanel').getByRole('link')).toHaveCount(3);
});

test('shows all of a log that comes in parts', async ({ page, startOwnFleet }) => {
  let jobId = '';
  const { address } = await startOwnFleet({
    installer: true,
    prepare: (database) => {
      jobId = database
        .insert(job)
        .values({ type: 'lock_down_machine', status: 'failed', finishedAt: new Date() })
        .returning()
        .get().id;
      const output = Array.from({ length: 8000 }, (_, index) => `Line ${index} ${'x'.repeat(100)}\n`).join('');
      database
        .insert(jobStep)
        .values({ jobId, order: 0, key: 'lockdown', status: 'failed', error: 'It broke', output })
        .run();
    },
  });
  // Not from the browser, which does not keep the text of a large page for long.
  const sent = await (await page.request.get(`${address}/jobs/${jobId}`)).text();
  expect(sent).toContain('Line 0 ');
  expect(sent).not.toContain('Line 7999 ');
  await openPage(page, `${address}/jobs/${jobId}`);
  const log = page.locator('pre');
  await expect(log).toContainText('Line 0 ');
  await expect(log).toContainText('Line 7999 ');
  expect((await log.textContent())?.match(/Line \d+ /g)).toHaveLength(8000);
});

test('answers for a job that does not exist', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addNewMachine });
  await openPage(page, `${address}/jobs/nothing`);
  await expect(page.getByText('There is no such page')).toBeVisible();
});
