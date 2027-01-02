import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { jobParametersSchema, saveJobParameters } from '../../src/server/jobs/jobParameters';
import { openDatabase, type Database } from '../../src/server/database/connection';
import {
  incident,
  integrationState,
  location,
  machine,
  monitor,
  monitorState,
  role,
} from '../../src/server/database/schema';
import { databaseFileIn } from '../../src/server/settings';
import type { PlaceResult } from '../../src/shared';
import { succeeded, type Step } from '../../src/worker/jobContext';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  expectReadableText,
  openPage,
  openTab,
  pick,
  takeScreenshot,
  test,
} from './helpers';
import { work } from './playWorker';

/** The worker asks real addresses, so a test only plays it. */
const answerWithLogin: Step = ({ database, job }) => {
  const { monitorTry } = jobParametersSchema.parse(job.parameters);
  const [central] = database.select({ id: machine.id }).from(machine).all();
  if (!monitorTry || !central) throw new Error('There is nothing to try');
  const result: PlaceResult = {
    machineId: central.id,
    placeName: 'atlas',
    family: 'ipv4',
    ok: false,
    excludedBy: null,
    statusCode: 401,
    responseMs: 35,
    error: 'It responded with status 401',
    certificateExpiresAt: null,
  };
  database.transaction((transaction) =>
    saveJobParameters(transaction, job.id, { monitorTry: { ...monitorTry, results: [result] } }),
  );
  return Promise.resolve(succeeded);
};

test('a monitor is tried, saved, paused, changed and deleted', async ({ page, startOwnFleet }) => {
  const { address, dataDirectory } = await startOwnFleet({ installer: true });
  await openPage(page, `${address}/machines/fleet-host`);
  await page.getByTestId('central_machine').getByRole('button', { name: 'Register' }).click();
  await expect(page.getByText('Registered as atlas (mgt01.nyc)')).toBeVisible();

  await openPage(page, `${address}/uptime`);
  await expect(page.getByText('You are not alerted when Fleet itself is down')).toBeVisible();
  await page.getByRole('button', { name: 'Add monitor' }).click();
  const form = page.getByRole('dialog');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form.getByText('Enter what to check')).toBeVisible();
  await form.getByLabel('Address', { exact: true }).fill('http://127.0.0.1/"');
  await form.getByRole('button', { name: 'Try it' }).click();
  await expect(form.getByText('An address cannot contain spaces, quotes or non-ASCII characters')).toBeVisible();
  await form.getByLabel('Address', { exact: true }).fill('shop.example.dev');
  await form.getByLabel('Name of the monitor').fill('Shop');
  await form.getByRole('button', { name: 'Try it' }).click();
  await expect(form.getByText('Fleet is checking from each location')).toBeVisible();
  await work(dataDirectory, { try_monitor: answerWithLogin });
  await expect(form.getByText('atlas, IPv4: Fails. It responded with status 401')).toBeVisible();
  await takeScreenshot(page, 'uptime-form');
  await form.getByRole('button', { name: 'Use 401 as the expected status' }).click();
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form).toBeHidden();

  const card = page.getByRole('region', { name: 'Shop' });
  await expect(card.getByText('https://shop.example.dev/')).toBeVisible();
  await expect(card.getByText('Not checked yet')).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await card.getByRole('button', { name: 'Pause alerts' }).click();
  await page.getByRole('menuitem', { name: 'For 4 hours' }).click();
  await expect(card.getByText('Alerts are paused until')).toBeVisible();
  await card.getByRole('button', { name: 'Turn alerts on' }).click();
  await expect(card.getByText('Alerts are paused until')).toBeHidden();

  await card.getByRole('button', { name: 'Edit' }).click();
  await form.getByText('More settings').click();
  await expect(form.getByTitle('401')).toBeVisible();
  await form.getByLabel('What to check').click();
  await pick(page, 'Port');
  await form.getByLabel('Name or IP address').fill('shop.example.dev');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form.getByText('Enter the port')).toBeVisible();
  await form.getByLabel('Port', { exact: true }).fill('5432');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(card.getByText('Port 5432 of shop.example.dev')).toBeVisible();
  await card.getByRole('button', { name: 'Turn off' }).click();
  await expect(card.getByText('This monitor is off')).toBeVisible();
  await card.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText('No monitors yet')).toBeVisible();
});

test('a machine shows its own monitors, with the state of each address family', async ({ page }) => {
  await openPage(page, '/');
  await page.getByRole('link', { name: 'atlas', exact: true }).locator('visible=true').first().click();
  await openTab(page, 'Uptime');
  const card = page.getByRole('region', { name: 'Photo library' });
  await expect(card.getByRole('region', { name: 'IPv4' }).getByText('Up', { exact: true })).toBeVisible();
  const other = card.getByRole('region', { name: 'IPv6' });
  await expect(other.getByText('Down', { exact: true })).toBeVisible();
  await expect(other.getByText('atlas: It responded with status 502')).toBeVisible();
  await card.getByText('Past incidents (1)').click();
  await expect(card.getByText('It responded with status 502, from atlas')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pause alerts for this machine' })).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'uptime-tab');
});

const longName = 'a-monitor-with-the-longest-name-'.repeat(4).slice(0, 100);

/** A machine with the longest name of a monitor and a certificate that ends soon, and with a port that should be closed. */
function addHardMonitors(database: Database) {
  const now = new Date();
  database.transaction((transaction) => {
    const { id: machineId } = transaction
      .insert(machine)
      .values({
        name: 'harbor',
        identifier: 'app01.nyc',
        sequence: 1,
        kind: 'vps',
        lifecycle: 'active',
        isCentral: true,
        primaryRoleId: transaction.select().from(role).where(eq(role.code, 'app')).get()?.id,
        locationId: transaction.select().from(location).where(eq(location.unlocode, 'US NYC')).get()?.id,
      })
      .returning()
      .get();
    const shared = { machineId, reach: 'internet' } as const;
    const add = (values: typeof monitor.$inferInsert) =>
      transaction.insert(monitor).values(values).returning().get().id;
    const website = add({ ...shared, name: longName, type: 'http', target: 'https://shop.example.dev/' });
    const port = add({ ...shared, name: 'Database', type: 'tcp', target: '192.0.2.10', port: 5432, expect: 'closed' });
    const state = { addressFamily: 'ipv4', checkedAt: now, stateSince: now } as const;
    const cause = 'Port 5432 is open, but should be closed';
    transaction
      .insert(monitorState)
      .values([
        { ...state, monitorId: website, state: 'down', certificateExpiresAt: new Date(now.getTime() + 86_400_000) },
        { ...state, monitorId: port, state: 'down', locationsFailing: ['harbor'] },
      ])
      .run();
    transaction
      .insert(incident)
      .values({ monitorId: port, addressFamily: 'ipv4', startedAt: now, locationsFailing: ['harbor'], cause })
      .run();
  });
}

test('the longest name, a certificate that ends soon and an open port fit and can be read', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addHardMonitors });
  const look = async () => {
    await expect(page.getByText('Renew it soon')).toBeVisible();
    await expectReadableText(page);
    await expectNoSidewaysScrolling(page);
    await expectCardsToHoldTheirContent(page);
  };
  await openPage(page, `${address}/uptime`);
  await look();
  const card = page.getByRole('region', { name: 'Database' });
  await expect(card.getByText('Open', { exact: true })).toBeVisible();
  await card.getByText('Past incidents (1)').click();
  await expect(card.getByText('still open, for')).toBeVisible();
  await openPage(page, `${address}/`);
  await expectNoSidewaysScrolling(page);
  await page.getByRole('link', { name: 'harbor', exact: true }).locator('visible=true').first().click();
  await expect(page.getByText(`${longName} is down`).locator('visible=true').first()).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await openTab(page, 'Uptime');
  await look();
  await takeScreenshot(page, 'uptime-long-name');
});

test('the address of the heartbeat is entered, tested and removed', async ({ page, startOwnFleet }) => {
  let isKnown = false;
  const server = createServer((_request, response) => void response.end(isKnown ? 'OK' : 'OK (not found)'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const signalAddress = `http://127.0.0.1:${(server.address() as AddressInfo).port}/example-secret`;
  const { address } = await startOwnFleet({ installer: true, environment: { FLEET_SECRET_KEY: 'a'.repeat(64) } });
  await openPage(page, `${address}/settings/integrations`);
  const card = page.getByTestId('heartbeat');
  await card.getByLabel('Ping URL').fill(signalAddress);
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(page.getByText('The external service does not recognize this check')).toBeVisible();
  isKnown = true;
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(page.getByTestId('heartbeat-state')).toHaveText('Working');

  await openPage(page, `${address}/settings/integrations`);
  expect(await page.content()).not.toContain('example-secret');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  const saved = page.getByTestId('heartbeat');
  await saved.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByTestId('heartbeat-state')).toHaveText('Not set');
  server.closeAllConnections();
  server.close();
});

test('a signal that was not sent because of the web app does not blame the ping URL', async ({
  page,
  startOwnFleet,
}) => {
  const server = createServer((_request, response) => void response.end('OK'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const problem = 'The web app did not respond, so no heartbeat was sent';
  const withOldSetup = { FLEET_SECRET_KEY: 'a'.repeat(64), FLEET_SOCKET_DIRECTORY: '' };
  const { address, dataDirectory } = await startOwnFleet({ installer: true, environment: withOldSetup });
  await openPage(page, `${address}/settings/integrations`);
  const card = page.getByTestId('heartbeat');
  const notice = card.getByText('Fleet sends signals even if the web app is down');
  await expect(notice).toHaveCount(0);
  await card.getByLabel('Ping URL').fill(`http://127.0.0.1:${(server.address() as AddressInfo).port}/example`);
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(notice).toBeVisible();

  const database = openDatabase(databaseFileIn(dataDirectory));
  const values = { integration: 'heartbeat', lastAttemptAt: new Date(), problem };
  database
    .insert(integrationState)
    .values(values)
    .onConflictDoUpdate({ target: integrationState.integration, set: values })
    .run();
  database.$client.close();
  await openPage(page, `${address}/settings/integrations`);
  await expect(card.getByText(problem)).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await openPage(page, address);
  const item = page.getByTestId('getting-started').getByRole('listitem').filter({ hasText: problem });
  await expect(item).toContainText('Last signal not sent');
  await expect(item).not.toContainText('Not working');
  server.closeAllConnections();
  server.close();
});
