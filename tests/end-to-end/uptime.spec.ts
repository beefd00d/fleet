import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { jobParametersSchema, saveJobParameters } from '../../src/server/jobs/jobParameters';
import { machine } from '../../src/server/database/schema';
import type { PlaceResult } from '../../src/shared';
import { succeeded, type Step } from '../../src/worker/jobContext';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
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
    isExcluded: false,
    statusCode: 401,
    responseMs: 35,
    error: 'It answered with 401',
    certificateExpiresAt: null,
  };
  database.transaction((transaction) =>
    saveJobParameters(transaction, job.id, { monitorTry: { ...monitorTry, results: [result] } }),
  );
  return Promise.resolve(succeeded);
};

test('a monitor is tried, saved, paused, changed and deleted', async ({ page, startOwnFleet }) => {
  const { address, dataDirectory } = await startOwnFleet({ installer: true });
  await openPage(page, `${address}/settings/setup`);
  await page.getByTestId('central_machine').getByRole('button', { name: 'Register' }).click();
  await expect(page.getByText('Registered as atlas (mgt01.nyc)')).toBeVisible();

  await openPage(page, `${address}/uptime`);
  await expect(page.getByText('Nobody tells you when Fleet itself is down')).toBeVisible();
  await page.getByRole('button', { name: 'Add monitor' }).click();
  const form = page.getByRole('dialog');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form.getByText('Enter what to check')).toBeVisible();
  await form.getByLabel('Address', { exact: true }).fill('http://127.0.0.1/"');
  await form.getByRole('button', { name: 'Try it' }).click();
  await expect(form.getByText('Spaces, quotes and letters outside of English')).toBeVisible();
  await form.getByLabel('Address', { exact: true }).fill('shop.example.dev');
  await form.getByLabel('Name of the monitor').fill('Shop');
  await form.getByRole('button', { name: 'Try it' }).click();
  await expect(form.getByText('Fleet checks it from each place')).toBeVisible();
  await work(dataDirectory, { try_monitor: answerWithLogin });
  await expect(form.getByText('atlas, IPv4: Fails. It answered with 401')).toBeVisible();
  await takeScreenshot(page, 'uptime-form');
  await form.getByRole('button', { name: 'Expect 401 from now on' }).click();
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
  await expect(other.getByText('atlas: It answered with 502')).toBeVisible();
  await card.getByText('Past incidents (1)').click();
  await expect(card.getByText('It answered with 502, from atlas')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pause alerts for this machine' })).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'uptime-tab');
});

test('the address of the heartbeat is entered in the setup, tested and removed', async ({ page, startOwnFleet }) => {
  let isKnown = false;
  const server = createServer((_request, response) => void response.end(isKnown ? 'OK' : 'OK (not found)'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const signalAddress = `http://127.0.0.1:${(server.address() as AddressInfo).port}/example-secret`;
  const { address } = await startOwnFleet({ installer: true, environment: { FLEET_SECRET_KEY: 'a'.repeat(64) } });
  await openPage(page, `${address}/settings/setup`);
  const card = page.getByTestId('heartbeat');
  await card.getByLabel('Address for the signals').fill(signalAddress);
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(page.getByText('The outside service does not know this check')).toBeVisible();
  isKnown = true;
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(card.getByText('Done', { exact: true })).toBeVisible();

  await openPage(page, `${address}/settings/integrations`);
  await expect(page.getByTestId('heartbeat-state')).toHaveText('Working');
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
