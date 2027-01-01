import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { machine, machineAddress, role } from '../../src/server/database/schema';
import { savePulseAccess } from '../../src/server/integrations/pulseAccess';
import { runScheduledTask } from '../../src/server/schedules/schedules';
import { databaseFileIn, parseWorkerSettings } from '../../src/server/settings';
import { readPulse } from '../../src/worker/tasks/readPulse';
import { readTrueNas } from '../../src/worker/trueNas/readTrueNas';
import { startFakePulse, trueNasInPulse, type FakePulse } from '../fakePulse';
import { degradedAlert, degradedPools, startFakeTrueNas, trueNasKeyText, trueNasUser } from '../fakeTrueNas';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  expectReadableText,
  openPage,
  pick,
  takeScreenshot,
  test,
} from './helpers';
import { addManyMachines } from './manyMachines';

const { signal } = new AbortController();
const secretKey = 'a1'.repeat(32);
const loopback = '127.0.0.1';

/** Stands in for the worker for one look at all TrueNAS systems. */
async function look(dataDirectory: string, change?: (database: Database) => void) {
  const database = openDatabase(databaseFileIn(dataDirectory));
  const settings = parseWorkerSettings({ FLEET_DATA_DIRECTORY: dataDirectory, FLEET_SECRET_KEY: secretKey });
  try {
    change?.(database);
    await runScheduledTask(
      database,
      { taskKey: 'truenas_read', machineId: null, dueAt: new Date() },
      () => readTrueNas(database, settings, signal, []),
      signal,
    );
  } finally {
    database.$client.close();
  }
}

/** The fake answers only on this computer, whose address nobody can enter on a page. */
function addLoopback(database: Database) {
  const { id: machineId } = database.select({ id: machine.id }).from(machine).all().at(-1) ?? {};
  if (!machineId) throw new Error('There is no machine');
  database
    .insert(machineAddress)
    .values({
      machineId,
      address: loopback,
      family: 'ipv4',
      scope: 'public',
      source: 'entered',
      firstSeenAt: new Date(),
      lastSeenAt: new Date(),
    })
    .run();
}

/** Stands in for the worker for one reading of Pulse. */
async function lookThroughPulse(dataDirectory: string, pulse: FakePulse) {
  const database = openDatabase(databaseFileIn(dataDirectory));
  const settings = parseWorkerSettings({ FLEET_DATA_DIRECTORY: dataDirectory, FLEET_SECRET_KEY: secretKey });
  try {
    savePulseAccess(database, settings, pulse.access, 'owner@example.dev');
    await runScheduledTask(
      database,
      { taskKey: 'pulse_read', machineId: null, dueAt: new Date() },
      () => readPulse(database, settings, signal, []),
      signal,
    );
  } finally {
    database.$client.close();
  }
}

async function expectToFit(page: Page) {
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

test('adds a TrueNAS system with its key, and shows its pools until and after a disk fails', async ({
  page,
  startOwnFleet,
}) => {
  const trueNas = await startFakeTrueNas();
  trueNas.answers['update.status'] = { code: 'NORMAL', status: { new_version: { version: '27.0.1' } }, error: null };
  const { address, dataDirectory } = await startOwnFleet({ environment: { FLEET_SECRET_KEY: secretKey } });
  await openPage(page, `${address}/machines/new`);
  await page.getByRole('radio', { name: 'At home', exact: true }).check();
  await page.getByLabel('IP address', { exact: true }).fill('192.168.1.20');
  await page.getByRole('radio', { name: /TrueNAS/ }).check();
  await button(page, 'Continue').click();
  await page.getByRole('combobox', { name: 'Where is it?' }).fill('Lond');
  await pick(page, 'London, LND, GB (lon)');
  await button(page, 'Confirm London').click();
  await page.getByLabel('Choose a name').fill('granite');
  await button(page, 'Add this machine').click();
  await expect(page.locator('.ant-page-header-heading')).toContainText('nas01.lon');

  // Nothing on it can be started.
  await expect(button(page, 'Set up')).toHaveCount(0);
  await expect(
    page.getByText('Fleet sets up a TrueNAS system only with a temporary key, on its TrueNAS tab.'),
  ).toBeVisible();
  for (const hidden of ['System', 'Disks', 'Schedules', 'Firewall']) {
    await expect(page.getByRole('tab', { name: hidden, exact: true })).toHaveCount(0);
  }
  const machinePage = page.url().split('?')[0] ?? '';

  // At home there is no way in without a gateway, and the page says so.
  const access = page.getByRole('region', { name: 'Optional: an API key for Fleet' });
  const enterKey = async (key: string) => {
    await access.getByLabel('User').fill(trueNasUser);
    await access.getByLabel('API key').fill(key);
  };
  await openPage(page, `${machinePage}?tab=truenas`);
  await expect(page.getByText('Pulse does not read this TrueNAS system yet')).toBeVisible();
  await enterKey('not a key');
  await button(page, 'Save').click();
  await expect(access.getByText('A key of TrueNAS is a number')).toBeVisible();
  await enterKey(trueNasKeyText);
  await button(page, 'Save').click();
  await expect(page.getByText('Fleet is reading TrueNAS')).toBeVisible();
  await look(dataDirectory);
  await expect(page.getByText('No machine at this home is the home gateway', { exact: false })).toBeVisible();

  await look(dataDirectory, addLoopback);
  await openPage(page, `${machinePage}?tab=truenas`);
  await access.getByRole('combobox', { name: 'Address' }).click();
  await pick(page, loopback);
  await access.getByLabel('Port').fill(String(trueNas.port));
  await enterKey(trueNasKeyText);
  await button(page, 'Replace').click();
  await expect(page.getByText('Fleet is reading TrueNAS')).toBeVisible();
  await look(dataDirectory);
  await expect(page.getByText(trueNas.fingerprint)).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'truenas-certificate');
  await button(page, 'Trust this certificate').click();
  await button(page, 'Trust it').click();
  await expect(page.getByText('Saved. Fleet reads TrueNAS within a minute').last()).toBeVisible();
  await look(dataDirectory);
  const pools = page.getByRole('region', { name: 'Pools' });
  await expect(pools).toContainText('tank');
  await expect(page.getByRole('region', { name: 'System' })).toContainText('25.10.10');
  await expect(page.getByRole('region', { name: 'Disks' })).toContainText('Serial number DATA2');

  await openPage(page, `${address}/updates`);
  await expect(page.getByText('Version 27.0.1').filter({ visible: true })).toHaveCount(1);
  await openPage(page, `${machinePage}?tab=updates`);
  await expect(page.getByRole('region', { name: 'Version of TrueNAS' })).toContainText('Version 27.0.1 is there');
  await expect(page.getByRole('button', { name: /install|restart/i })).toHaveCount(0);

  trueNas.answers['pool.query'] = degradedPools;
  trueNas.answers['alert.list'] = [degradedAlert];
  await look(dataDirectory);
  await openPage(page, `${machinePage}?tab=truenas`);
  await expect(pools).toContainText('DEGRADED');
  await expect(page.getByRole('region', { name: 'Alerts' })).toContainText('Pool tank state is DEGRADED');
  await expect(page.locator('.ant-page-header')).toContainText('Finding: Storage');
  await expectToFit(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'truenas-degraded');

  await openPage(page, `${machinePage}?tab=checks`);
  await expect(page.getByText('The pool tank is DEGRADED')).toBeVisible();
  await expect(button(page, 'Fix it')).toHaveCount(0);
  await expectToFit(page);

  trueNas.loginResult = 'AUTH_ERR';
  await look(dataDirectory);
  await openPage(page, `${machinePage}?tab=truenas`);
  await expect(page.getByText('TrueNAS refuses the API key', { exact: false })).toBeVisible();
  await expect(pools).toContainText('DEGRADED');
  expect(await page.content()).not.toContain(trueNasKeyText);

  await button(page, 'Remove').click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(pools).toHaveCount(0);
  await expect(button(page, 'Save')).toBeVisible();
  await trueNas.stop();
});

test('shows a TrueNAS system that Pulse reads, without a key in Fleet', async ({ page, startOwnFleet }) => {
  const pulse = await startFakePulse();
  pulse.items = [];
  pulse.trueNas = trueNasInPulse('faulted');
  let machineId = '';
  const { address, dataDirectory } = await startOwnFleet({
    environment: { FLEET_SECRET_KEY: secretKey },
    prepare: (database) => {
      addManyMachines(database, 1);
      const trueNas = database.select().from(role).where(eq(role.code, 'nas')).get();
      machineId = database
        .update(machine)
        .set({ name: 'granite', primaryRoleId: trueNas?.id, kind: 'dedicated', hosting: 'home' })
        .returning({ id: machine.id })
        .get().id;
    },
  });
  await lookThroughPulse(dataDirectory, pulse);

  const machinePage = `${address}/machines/${machineId}`;
  await openPage(page, `${machinePage}?tab=truenas`);
  const pools = page.getByRole('region', { name: 'Pools' });
  await expect(pools).toContainText('SUSPENDED');
  await expect(page.getByText('Read by Pulse', { exact: false })).toBeVisible();
  await expect(page.getByRole('region', { name: 'System' })).toContainText('25.10.10');
  await expect(page.getByText('You do not need this when Pulse reads the system', { exact: false })).toBeVisible();
  await expect(page.locator('.ant-page-header')).toContainText('Critical finding: Storage');
  await expectToFit(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'truenas-through-pulse');

  await openPage(page, `${machinePage}?tab=checks`);
  await expect(page.getByText('The pool vault is SUSPENDED')).toBeVisible();
  await expect(button(page, 'Fix it')).toHaveCount(0);
  await openPage(page, `${machinePage}?tab=updates`);
  await expect(page.getByRole('region', { name: 'Version of TrueNAS' })).toContainText(
    'It is not known whether there is a newer version',
  );
  await expectToFit(page);
  await openPage(page, `${address}/updates`);
  await expect(page.getByText('Not checked by Fleet').filter({ visible: true }).first()).toBeVisible();
  await pulse.stop();
});
