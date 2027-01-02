import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { location, machine, machineAddress, role, sshAccess } from '../../src/server/database/schema';
import { saveAudit } from '../../src/server/detection/savedAudit';
import { logServerAccess, saveLogServer } from '../../src/server/logServers/logServers';
import { saveLogSpace } from '../../src/server/logServers/logSpace';
import { saveLogServerState } from '../../src/server/logs/logSnapshots';
import { parseWorkerSettings } from '../../src/server/settings';
import { parseAudit } from '../../src/shared';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  expectReadableText,
  openPage,
  takeScreenshot,
  test,
} from './helpers';

const secretKey = 'a'.repeat(64);
const longName = `${'very-long-name-of-a-machine-'.repeat(2)}copper`;
const gibibyte = 1024 ** 3;
const addresses = ['100.64.0.21', '100.64.0.22', '100.64.0.23'];
const { sections } = JSON.parse(readFileSync('tests/recorded/fleetAudit/later-checks.json', 'utf8')) as {
  sections: { services: { log_delivery: object } };
};
const running = { running: true, starts_at_boot: true, active_state: 'active', enabled_state: 'enabled' };

/** Two machines with the role `log`, one that sends its logs to both and the central machine, which does not. */
function addMachines(database: Database) {
  const place = database.update(location).set({ inUse: true }).where(eq(location.unlocode, 'US NYC')).returning().get();
  const now = new Date();
  const add = (name: string, code: string, values: Partial<typeof machine.$inferInsert> = {}) => {
    const roleId = database.select().from(role).where(eq(role.code, code)).get()?.id;
    const { id } = database
      .insert(machine)
      .values({
        name,
        kind: 'vps',
        lifecycle: 'active',
        manageLevel: 'manage',
        primaryRoleId: roleId,
        locationId: place.id,
        ...values,
      })
      .returning()
      .get();
    return id;
  };
  const connect = (machineId: string, address: string) => {
    const shared = { family: 'ipv4', scope: 'tailnet', source: 'detected', isPrimary: true } as const;
    database
      .insert(machineAddress)
      .values({ machineId, address, ...shared, firstSeenAt: now, lastSeenAt: now })
      .run();
    database
      .insert(sshAccess)
      .values({
        machineId,
        host: address,
        port: 5822,
        username: 'alex',
        method: 'fleet_key',
        status: 'working',
        hostKey: 'ssh-ed25519 AAAA',
      })
      .run();
  };
  const ids = [add(longName, 'log'), add('basalt', 'log'), add('marble', 'app')];
  ids.forEach((id, index) => connect(id, addresses[index] ?? ''));
  add('atlas', 'mgt', { isCentral: true });
  const audit = parseAudit({
    schema_version: 1,
    sections: { services: { ...sections.services, vlagent: { status: 'known', value: running } } },
  });
  if (audit) database.transaction((transaction) => saveAudit(transaction, ids[2] ?? '', audit, now));
  return ids;
}
function addServers(database: Database, ids: string[]) {
  database.transaction((transaction) => {
    ids.forEach((machineId, index) =>
      saveLogServer(transaction, { machineId, address: addresses[index] ?? '', port: 9427 }),
    );
    const space = { limitBytes: 35 * gibibyte, freeBytes: 20 * gibibyte, days: 7 };
    saveLogSpace(
      transaction,
      ids.map((machineId) => ({ machineId, usedBytes: 2 * gibibyte, ...space, isReadOnly: false })),
    );
    const now = new Date().toISOString();
    const store = {
      receivedLines: 5000,
      olderLines: null,
      refusingSince: now,
      storesSince: null,
      refusedAt: now,
      fullAt: now,
      isReadOnly: true,
      hasLaterDays: true,
      linesAhead: 12,
      discardedLines: 1,
    };
    const [, second] = ids;
    if (second)
      saveLogServerState(transaction, second, { lastAnswerAt: now, answersSince: null, trouble: null, store });
  });
}
const environment = { FLEET_SECRET_KEY: secretKey };

test('without a log server it says so, and what is needed', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, environment });
  await openPage(page, `${address}/settings/integrations`);
  const card = page.getByTestId('log-servers');
  await expect(card.getByText('Logs are not being collected')).toBeVisible();
  await expect(card.getByText('No machine has the role Logging yet. Add one and choose that role')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Send from all machines' })).toHaveCount(0);
});

test('with machines that are not set up yet it names them and leads to their setup', async ({
  page,
  startOwnFleet,
}) => {
  const prepare = (database: Database) => {
    const ids = addMachines(database);
    for (const id of ids.slice(0, 2)) {
      database.update(machine).set({ lifecycle: 'draft', manageLevel: 'record' }).where(eq(machine.id, id)).run();
    }
  };
  const { address } = await startOwnFleet({ installer: true, environment, prepare });
  await openPage(page, `${address}/settings/integrations`);
  const card = page.getByTestId('log-servers');
  await expect(card.getByText('have the role Logging, but Fleet has not set them up yet')).toBeVisible();
  await expect(card.getByText('Add one and choose that role')).toHaveCount(0);
  await expectNoSidewaysScrolling(page);
  await expectReadableText(page);
  await card.getByRole('link', { name: 'Set up basalt' }).click();
  await expect(page).toHaveURL(/\/machines\/[^/]+\/setup/);
});

test('with one it says that there is only one copy, and offers the next', async ({ page, startOwnFleet }) => {
  const prepare = (database: Database) => addServers(database, addMachines(database).slice(0, 1));
  const { address } = await startOwnFleet({ installer: true, environment, prepare });
  await openPage(page, `${address}/settings/integrations`);
  await expect(page.getByTestId('log-servers-state')).toHaveText('Needs attention');
  const card = page.getByTestId('log-servers');
  await expect(card.getByText('Logs have only one copy')).toBeVisible();
  await expect(card.getByRole('button', { name: `Test ${longName}` })).toBeDisabled();
  await expect(card.getByRole('button', { name: 'Install the log server on basalt' })).toBeVisible();
  await expect(card.getByText('The log server tokens cannot be decrypted').first()).toBeVisible();
});

test('with two it sends from all machines and tests one of them', async ({ page, startOwnFleet }) => {
  const prepare = (database: Database) => addServers(database, addMachines(database).slice(0, 2));
  const { address, dataDirectory } = await startOwnFleet({ installer: true, environment, prepare });
  const settings = parseWorkerSettings({ FLEET_DATA_DIRECTORY: dataDirectory, ...environment });
  logServerAccess.save(settings, { readToken: 'b'.repeat(64), writeToken: 'c'.repeat(64) });
  await openPage(page, `${address}/settings/integrations`);
  const card = page.getByTestId('log-servers');
  for (const text of [
    'Its disk is nearly full',
    'It has not responded since',
    "It discards today's lines",
    'It has lines dated later than tomorrow',
    '12 lines with a time in the future',
    '1 line discarded since its last start',
  ]) {
    await expect(card.getByText(text)).toHaveCount(1);
    await expect(card.getByText(text)).toBeVisible();
  }
  await expect(card.getByText('Sends its logs', { exact: true })).toHaveCount(1);
  await expect(card.getByText('./bootstrap/install.sh --logs')).toBeVisible();
  await expect(card.getByText(/can be down for about \d+ (hours|days)/)).toBeVisible();
  expect(await page.content()).not.toContain('c'.repeat(64));
  await expectReadableText(page);
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'log-servers');

  await card.getByRole('button', { name: 'Test basalt' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Stop and test' }).click();
  await expect(page).toHaveURL(/\/jobs\//);
  await expect(page.getByText('Test a log server').locator('visible=true').first()).toBeVisible();

  await openPage(page, `${address}/settings/integrations`);
  await card.getByRole('button', { name: 'Send from all machines' }).click();
  await expect(page.getByText('2 jobs have started').locator('visible=true')).toBeVisible();
  await expect(page.getByRole('dialog').getByText(/^basalt:/)).toBeVisible();
});
