import type { Page } from '@playwright/test';
import { eq, ne } from 'drizzle-orm';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { machine, machineAddress, role } from '../../src/server/database/schema';
import { savePulseAccess } from '../../src/server/integrations/pulseAccess';
import { logServerAccess, saveLogServer } from '../../src/server/logServers/logServers';
import { claimJob } from '../../src/server/jobs/claimJob';
import { databaseFileIn, parseWorkerSettings } from '../../src/server/settings';
import { jobTypes } from '../../src/shared';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { runJob } from '../../src/worker/runJob';
import { logReadToken, startFakeLogServer, type FakeLogServer } from '../fakeLogServer';
import { startFakePulse, type FakePulse } from '../fakePulse';
import { exampleClient, startFakeTailscale, type FakeTailscale } from '../fakeTailscale';
import { startFakeTrueNas, type FakeTrueNas } from '../fakeTrueNas';
import { administrator, prepareForSetup, temporaryKeyText, type FakeSystem } from '../fakeTrueNasSetup';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  expectReadableText,
  openPage,
  takeScreenshot,
  test,
} from './helpers';
import { addManyMachines } from './manyMachines';

const secretKey = 'a1'.repeat(32);
const loopback = '127.0.0.1';

interface Outside {
  trueNas: FakeTrueNas;
  system: FakeSystem;
  pulse: FakePulse;
  tailscale: FakeTailscale;
}

const settingsOf = (dataDirectory: string, { tailscale }: Pick<Outside, 'tailscale'>) =>
  parseWorkerSettings({
    FLEET_DATA_DIRECTORY: dataDirectory,
    FLEET_SECRET_KEY: secretKey,
    FLEET_TAILSCALE_ADDRESS: tailscale.address,
    FLEET_TAILSCALE_CLIENT_ID: exampleClient.clientId,
    FLEET_TAILSCALE_CLIENT_SECRET: exampleClient.clientSecret,
  });

/** Stands in for the worker for the next job, with the real steps. */
async function work(dataDirectory: string, outside: Outside) {
  const database = openDatabase(databaseFileIn(dataDirectory));
  try {
    await expect.poll(() => claimNext(database)).toBe(true);
    const job = claimed.pop();
    if (!job) throw new Error('There is no job in the queue');
    const settings = settingsOf(dataDirectory, outside);
    await runJob(job, { database, settings, definitions: jobDefinitions, stopping: new AbortController().signal });
  } finally {
    database.$client.close();
  }
}
const claimed: NonNullable<ReturnType<typeof claimJob>>[] = [];
function claimNext(database: Database): boolean {
  const job = claimJob(database, jobTypes);
  if (job) claimed.push(job);
  return job !== undefined;
}

async function startOutside(): Promise<Outside & { stop: () => Promise<void> }> {
  const trueNas = await startFakeTrueNas();
  const pulse = await startFakePulse();
  const tailscale = await startFakeTailscale();
  const stop = async () => {
    await Promise.all([trueNas.stop(), pulse.stop(), tailscale.stop()]);
  };
  return { trueNas, system: prepareForSetup(trueNas), pulse, tailscale, stop };
}

/** Gives its ID. */
function addTrueNas(database: Database, otherMachines = 0): string {
  addManyMachines(database, 1 + otherMachines);
  const trueNas = database.select().from(role).where(eq(role.code, 'nas')).get();
  const machineId = database.select().from(machine).get()?.id ?? '';
  database
    .update(machine)
    .set({ name: 'granite', primaryRoleId: trueNas?.id, kind: 'dedicated', hosting: 'provider' })
    .where(eq(machine.id, machineId))
    .run();
  database.delete(machineAddress).where(eq(machineAddress.machineId, machineId)).run();
  const seen = { firstSeenAt: new Date(), lastSeenAt: new Date() };
  const values = { machineId, address: loopback, family: 'ipv4', scope: 'public', source: 'entered', ...seen } as const;
  database.insert(machineAddress).values(values).run();
  return machineId;
}

/** The first two other machines are log servers then. */
function addLogServers(database: Database, dataDirectory: string, outside: Outside, servers: FakeLogServer[]) {
  const others = database.select().from(machine).where(ne(machine.name, 'granite')).limit(servers.length).all();
  servers.forEach(({ address, port }, index) => {
    const { id: machineId } = others[index] ?? { id: '' };
    database.transaction((transaction) => saveLogServer(transaction, { machineId, address, port }));
  });
  logServerAccess.save(settingsOf(dataDirectory, outside), { readToken: logReadToken, writeToken: 'd'.repeat(64) });
  outside.system.logServers = servers;
  return others.map(({ name }) => name);
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function expectToFit(page: Page) {
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
}

async function showChanges(page: Page, dataDirectory: string, outside: Outside) {
  const setup = page.getByRole('region', { name: 'Set up with a temporary key' });
  await setup.getByLabel('Port').fill(String(outside.trueNas.port));
  await button(page, 'Read the certificate').click();
  await work(dataDirectory, outside);
  await expect(setup.getByText(outside.trueNas.fingerprint)).toBeVisible();
  // No key can be entered before the certificate is confirmed.
  await expect(setup.getByLabel('Temporary key')).toHaveCount(0);
  await button(page, 'The fingerprint matches').click();
  await setup.getByLabel('Administrator').fill(administrator);
  await setup.getByLabel('Temporary key').fill(temporaryKeyText);
  await button(page, 'Show what Fleet would change').click();
  await expect(page.getByText('Nothing has been changed yet', { exact: false })).toBeVisible();
  await work(dataDirectory, outside);
}

test('sets up TrueNAS with a temporary key after showing every change', async ({ page, startOwnFleet }) => {
  const outside = await startOutside();
  const logServers = [await startFakeLogServer('127.0.0.2'), await startFakeLogServer('127.0.0.3')];
  let machineId = '';
  const { address, dataDirectory } = await startOwnFleet({
    environment: { FLEET_SECRET_KEY: secretKey },
    prepare: (database) => {
      machineId = addTrueNas(database, 2);
    },
  });
  const database = openDatabase(databaseFileIn(dataDirectory));
  savePulseAccess(database, settingsOf(dataDirectory, outside), outside.pulse.access, 'owner@example.dev');
  const logNames = addLogServers(database, dataDirectory, outside, logServers);
  database.$client.close();

  await openPage(page, `${address}/machines/${machineId}?tab=truenas`);
  await expect(page.getByText('have TrueNAS send its logs to the log servers', { exact: false })).toBeVisible();
  await showChanges(page, dataDirectory, outside);
  const changes = page.getByRole('region', { name: 'What Fleet would change' });
  await expect(changes.getByRole('listitem')).toHaveCount(7);
  await expect(changes).toContainText('installs the app "Tailscale", version 1.4.38');
  await expect(changes).toContainText('creates the user "pulse" without a password');
  await expect(changes).toContainText(`sends its logs to ${logNames[0]} (127.0.0.2:5514) and ${logNames[1]}`);
  await expect(changes).toContainText('also sends its audit logs');
  await expect(changes).toContainText('In TrueNAS: deletes the temporary key');
  await expectToFit(page);
  await takeScreenshot(page, 'truenas-setup-changes');
  await changes.getByLabel('Continue without the Tailscale app').check();
  await expect(changes.getByRole('listitem')).toHaveCount(4);
  await expect(page.getByText('only through the Tailscale app', { exact: false })).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'truenas-setup-without-logs');
  await changes.getByLabel('Continue without the Tailscale app').uncheck();
  expect(outside.system.changes).toEqual([]);

  await button(page, 'Make these changes').click();
  await expect(page.locator('.ant-page-header')).toContainText('Set up TrueNAS');
  await work(dataDirectory, outside);
  await expect(page.getByText('The temporary key is deleted')).toBeVisible();
  await expect(page.getByText('TrueNAS refused a new login with it', { exact: false })).toBeVisible();
  await expect(
    page.getByText(`A line from TrueNAS arrived on ${logNames.join(' and ')}`, { exact: false }).first(),
  ).toBeVisible();
  await expect(button(page, 'Run again')).toHaveCount(0);
  await expectToFit(page);
  await takeScreenshot(page, 'truenas-setup-done');
  expect(await page.content()).not.toContain(temporaryKeyText);
  expect(outside.pulse.connections).toHaveLength(1);

  // The key does not work any more, and the page says so.
  await openPage(page, `${address}/machines/${machineId}?tab=truenas`);
  await showChanges(page, dataDirectory, outside);
  await expect(page.getByText('Nothing was changed')).toBeVisible();
  await expect(page.getByText('TrueNAS refuses the API key', { exact: false })).toBeVisible();
  await Promise.all([outside.stop(), ...logServers.map(({ stop }) => stop())]);
});

test('says what the owner has to do about the app and the key when a setup stops', async ({ page, startOwnFleet }) => {
  const outside = await startOutside();
  outside.system.pool = null;
  let machineId = '';
  const { address, dataDirectory } = await startOwnFleet({
    environment: { FLEET_SECRET_KEY: secretKey },
    prepare: (database) => {
      machineId = addTrueNas(database);
    },
  });
  const tab = `${address}/machines/${machineId}?tab=truenas`;
  await openPage(page, tab);
  await showChanges(page, dataDirectory, outside);
  await expect(page.getByText('Fleet cannot set it up right now')).toBeVisible();
  await expect(page.getByText('Fleet has no access to Pulse', { exact: false })).toBeVisible();
  await expect(page.getByText('still exists on TrueNAS', { exact: false })).toBeVisible();
  await expect(button(page, 'Make these changes')).toHaveCount(0);

  const database = openDatabase(databaseFileIn(dataDirectory));
  savePulseAccess(database, settingsOf(dataDirectory, outside), outside.pulse.access, 'owner@example.dev');
  database.$client.close();
  outside.pulse.canLogIn = () => false;
  await openPage(page, tab);
  await showChanges(page, dataDirectory, outside);
  await expect(page.getByText('TrueNAS has no pool for apps yet', { exact: false })).toBeVisible();
  await expect(button(page, 'Make these changes')).toBeDisabled();
  await expectToFit(page);
  await takeScreenshot(page, 'truenas-setup-blocked');
  await page.getByLabel('Continue without the Tailscale app').check();
  await button(page, 'Make these changes').click();
  await expect(page.locator('.ant-page-header')).toContainText('Set up TrueNAS');
  await work(dataDirectory, outside);
  await expect(page.getByText('Check the temporary key')).toBeVisible();
  await expect(page.getByText('Pulse cannot reach TrueNAS', { exact: false }).first()).toBeVisible();
  await expect(page.getByText('"My API Keys"', { exact: false })).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'truenas-setup-failed');
  await page.getByRole('link', { name: 'Start again' }).click();
  await expect(button(page, 'Read the certificate')).toBeVisible();
  await outside.stop();
});

test('asks which connection of Pulse is this system before a key is deleted', async ({ page, startOwnFleet }) => {
  const outside = await startOutside();
  let machineId = '';
  const { address, dataDirectory } = await startOwnFleet({
    environment: { FLEET_SECRET_KEY: secretKey },
    prepare: (database) => {
      machineId = addTrueNas(database);
    },
  });
  const database = openDatabase(databaseFileIn(dataDirectory));
  savePulseAccess(database, settingsOf(dataDirectory, outside), outside.pulse.access, 'owner@example.dev');
  database.$client.close();
  outside.system.users.push({ id: 50, username: 'pulse', roles: ['READONLY_ADMIN'], locked: false });
  outside.system.apiKeys.push({ id: 8, name: 'fleet-pulse', username: 'pulse', key: '8-old' });
  const other = { port: 443, username: 'pulse', apiKey: '8-old', fingerprint: '', insecureSkipVerify: true };
  outside.pulse.connections = [
    { id: 'truenas-1', name: 'basalt', host: 'nas.example.dev', ...other },
    { id: 'truenas-2', name: 'marble', host: '[2001:db8::5]', ...other },
  ];

  await openPage(page, `${address}/machines/${machineId}?tab=truenas`);
  await showChanges(page, dataDirectory, outside);
  await expect(page.getByText('Does Pulse already have this system?')).toBeVisible();
  await expect(
    page.getByText('cannot tell whether Pulse uses it for "basalt", which currently works', { exact: false }),
  ).toBeVisible();
  await page.getByLabel('Continue without the Tailscale app').check();
  await expect(button(page, 'Make these changes')).toBeDisabled();
  await expect(page.getByLabel('None of these is this system')).toHaveCount(0);
  await expectToFit(page);
  await takeScreenshot(page, 'truenas-setup-unsure');
  await page.getByLabel('basalt at nas.example.dev:443', { exact: false }).check();
  const changes = page.getByRole('region', { name: 'What Fleet would change' });
  await expect(changes.getByRole('listitem').filter({ hasText: '"basalt"' })).toContainText(
    'you identified as this system',
  );
  await expect(changes).toContainText('stops working. In Pulse, this may be "marble"');
  await button(page, 'Make these changes').click();
  await expect(page.locator('.ant-page-header')).toContainText('Set up TrueNAS');
  await work(dataDirectory, outside);
  await expect(page.getByText('The temporary key is deleted')).toBeVisible();
  expect(outside.pulse.connections.map(({ id, host }) => [id, host])).toEqual([
    ['truenas-1', loopback],
    ['truenas-2', '[2001:db8::5]'],
  ]);
  await outside.stop();
});
