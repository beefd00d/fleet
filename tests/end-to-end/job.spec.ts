import { eq } from 'drizzle-orm';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { fleetKey, location, machine, machineAddress, role } from '../../src/server/database/schema';
import { claimJob } from '../../src/server/jobs/claimJob';
import { databaseFileIn, parseWorkerSettings } from '../../src/server/settings';
import { readAccess, saveAccess } from '../../src/server/ssh/access';
import { jobParametersSchema } from '../../src/server/jobs/jobParameters';
import { jobStepKeys } from '../../src/shared';
import { skipped, StepFailure, succeeded, type Step } from '../../src/worker/jobContext';
import { runJob } from '../../src/worker/runJob';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  takeScreenshot,
  test,
} from './helpers';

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
  database
    .insert(fleetKey)
    .values([
      { type: 'ed25519', fingerprint: 'SHA256:first', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFleet fleet' },
      { type: 'rsa4096', fingerprint: 'SHA256:second', publicKey: 'ssh-rsa AAAAB3NzaC1yc2EFleet fleet' },
    ])
    .run();
}

/** Stands in for the worker, with steps that reach no machine. */
async function work(dataDirectory: string, steps: Record<string, Step>) {
  const database = openDatabase(databaseFileIn(dataDirectory));
  try {
    const job = claimJob(database, Object.keys(jobStepKeys));
    if (!job) throw new Error('There is no job in the queue');
    await runJob(job, {
      database,
      settings: parseWorkerSettings({ FLEET_DATA_DIRECTORY: dataDirectory }),
      definitions: { [job.type]: { steps } },
      stopping: new AbortController().signal,
    });
  } finally {
    database.$client.close();
  }
}

const readKey: Step = ({ database, job }) => {
  const access = readAccess(database, jobParametersSchema.parse(job.parameters).accessId);
  if (!access) throw new Error('There is no way in');
  saveAccess(database, access, { method: 'fleet_key', status: 'untested', hostKey: 'ssh-ed25519 AAAAexample' });
  return Promise.resolve(succeeded);
};
const done: Step = () => Promise.resolve(succeeded);
const allDone = Object.fromEntries(jobStepKeys.set_up_machine.map((key) => [key, done]));

test('sets up a machine and follows the job', async ({ page, startOwnFleet, hasTouch }) => {
  const { address, dataDirectory } = await startOwnFleet({ installer: true, prepare: addNewMachine });
  await openPage(page, address);
  await page.getByRole('link', { name: 'copper', exact: true }).locator('visible=true').click();
  await page.getByRole('button', { name: 'Set up' }).click();
  const drawer = page.getByRole('dialog', { name: 'Set up copper' });
  await drawer.getByRole('button', { name: 'Read the fingerprint' }).click();
  await expect(drawer.getByText('Waiting for another job to finish')).toBeVisible();
  await work(dataDirectory, { read_host_key: readKey });
  await expect(drawer.getByText('SHA256:')).toBeVisible();
  await expect(drawer.getByText('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFleet fleet')).toBeVisible();
  await drawer.getByText('With a password', { exact: true }).click();
  await drawer.getByRole('button', { name: 'start the setup' }).click();
  await expect(drawer.getByText('Enter the password')).toBeVisible();
  await drawer.getByLabel('Password', { exact: true }).fill(password);
  await takeScreenshot(page, 'job-start');
  await drawer.getByRole('button', { name: 'start the setup' }).click();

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
  await expect(page.getByRole('tabpanel').getByRole('link')).toHaveCount(2);
});

test('answers for a job that does not exist', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addNewMachine });
  await openPage(page, `${address}/jobs/nothing`);
  await expect(page.getByText('There is no such page')).toBeVisible();
});
