import type { Page } from '@playwright/test';
import type { Database } from '../../src/server/database/connection';
import {
  integrationState,
  job,
  machine,
  machineAddress,
  snapshot,
  sshAccess,
  trafficPeriod,
} from '../../src/server/database/schema';
import type { PulseSnapshot } from '../../src/server/integrations/pulse';
import type { JsonValue } from '../../src/shared';
import { atlasAlert } from '../fakePulse';
import { expect, expectNoSidewaysScrolling, openPage, takeScreenshot, test } from './helpers';
import { addManyMachines } from './manyMachines';

const gigabyte = 1024 ** 3;
const hour = 3_600_000;
const secretKey = 'a'.repeat(64);
const usage: PulseSnapshot = {
  isUp: true,
  cpuPercent: 12.34,
  memoryUsedBytes: 3 * gigabyte,
  memoryTotalBytes: 8 * gigabyte,
  diskUsedBytes: 41 * gigabyte,
  diskTotalBytes: 80 * gigabyte,
  threads: 4,
  networks: [{ name: 'eth0', addresses: ['192.0.2.10'], receivedBytes: 1, sentBytes: 1 }],
  gatewayInterface: 'eth0',
  startedAt: '2026-12-01T10:00:00.000Z',
  reportedAt: '2026-12-31T10:00:00.000Z',
  alerts: [{ id: 'a1', severity: 'warning', message: atlasAlert?.message ?? '', since: null }],
};

/** One machine as Pulse described it at this moment, with traffic of a provider whose way of counting nobody knows. */
function addUsage(database: Database, readAt: Date, problem: string | null = null) {
  addManyMachines(database, 1);
  const { id: machineId } = database
    .update(machine)
    .set({ hosting: 'provider', trafficAllowanceTb: 2, trafficCounting: 'unknown', trafficResetDay: null })
    .returning({ id: machine.id })
    .get();
  const payload = usage as unknown as JsonValue;
  database.insert(snapshot).values({ machineId, integration: 'pulse', payload, fetchedAt: readAt }).run();
  database
    .insert(trafficPeriod)
    .values({
      machineId,
      periodStart: new Date(Date.now() - 240 * hour),
      periodEnd: new Date(Date.now() + 480 * hour),
      bytesIn: 0.4e12,
      bytesOut: 0.7e12,
      complete: false,
    })
    .run();
  database
    .insert(integrationState)
    .values({ integration: 'pulse', lastAttemptAt: new Date(), lastSuccessAt: readAt, problem })
    .run();
  return machineId;
}

test('shows the use and the traffic of a machine', async ({ page, startOwnFleet }) => {
  let id = '';
  const { address } = await startOwnFleet({
    prepare: (database) => {
      id = addUsage(database, new Date());
    },
  });
  await openPage(page, `${address}/machines/${id}?tab=usage`);
  const now = page.getByRole('region', { name: 'Current usage' });
  await expect(now).toContainText('12.3% of 4 threads');
  await expect(now).toContainText('3.0 of 8.0 GB (37%)');
  await expect(now).toContainText('41.0 of 80.0 GB (51%)');
  await expect(now.getByRole('list', { name: 'Pulse alerts' }).getByRole('listitem')).toHaveCount(1);
  await expect(now.getByText(/^Outdated data/)).toHaveCount(0);
  const traffic = page.getByRole('region', { name: 'Traffic' });
  await expect(traffic).toContainText('Counting method not confirmed');
  await expect(traffic).toContainText('Counted of 2 TB');
  await expect(traffic).toContainText('1.10 TB (55%)');
  await expect(traffic).toContainText('Incomplete: part of this period was not recorded');
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'usage');
});

test('keeps the last use of a machine and calls it old when Pulse is stopped', async ({ page, startOwnFleet }) => {
  let id = '';
  const { address } = await startOwnFleet({
    prepare: (database) => {
      id = addUsage(database, new Date(Date.now() - 2 * hour), 'Pulse cannot be reached');
    },
  });
  await openPage(page, `${address}/machines/${id}?tab=usage`);
  const now = page.getByRole('region', { name: 'Current usage' });
  await expect(now.getByText(/^Outdated data, read from Pulse/)).toBeVisible();
  await expect(now).toContainText('12.3% of 4 threads');
});

async function enterAccess(page: Page) {
  const card = page.getByTestId('pulse');
  await card.getByLabel('Address for Fleet').fill('http://172.20.0.1:7655');
  await card.getByLabel('Address for the machines').fill('https://pulse.example.ts.net');
  await card.getByLabel('Read token').fill('r'.repeat(64));
  await card.getByLabel('Token for adding machines').fill('s'.repeat(64));
  await card.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByTestId('pulse-state')).toHaveText('Not read yet');
}

test('the access to Pulse is entered, kept secret and removed', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ environment: { FLEET_SECRET_KEY: secretKey } });
  await openPage(page, `${address}/settings/integrations`);
  const card = page.getByTestId('pulse');
  await expect(card).toContainText('install.sh --pulse');
  await enterAccess(page);
  // The form is emptied just after the state has changed.
  await expect(card.getByLabel('Read token')).toHaveValue('');
  expect(await page.content()).not.toContain('r'.repeat(64));
  await expectNoSidewaysScrolling(page);
  await card.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByTestId('pulse-state')).toHaveText('Not set');
});

test('warns when the setup ended without Pulse, and installs the agent again', async ({ page, startOwnFleet }) => {
  let id = '';
  const { address } = await startOwnFleet({
    environment: { FLEET_SECRET_KEY: secretKey },
    prepare: (database) => {
      addManyMachines(database, 1);
      id = database.update(machine).set({ manageLevel: 'manage' }).returning().get().id;
      const host = '100.64.0.9';
      const seenAt = new Date();
      database
        .insert(machineAddress)
        .values({
          machineId: id,
          address: host,
          family: 'ipv4',
          scope: 'tailnet',
          source: 'detected',
          firstSeenAt: seenAt,
        })
        .run();
      const hostKey = 'ssh-ed25519 AAAAexample';
      database
        .insert(sshAccess)
        .values({ machineId: id, host, port: 5822, username: 'fleet', method: 'fleet_key', hostKey, status: 'working' })
        .run();
      const parameters = { optionalStepProblems: { pulse: 'This machine cannot reach Pulse' } };
      database
        .insert(job)
        .values({ type: 'set_up_machine', machineId: id, status: 'succeeded', finishedAt: seenAt, parameters })
        .run();
    },
  });
  const warning = page.getByRole('alert').filter({ hasText: 'The setup could not connect this machine to Pulse' });
  const install = page.getByRole('button', { name: 'Install the Pulse agent again' });
  await openPage(page, `${address}/machines/${id}`);
  await expect(warning).toContainText('This machine cannot reach Pulse');
  await expect(warning).toContainText('Pulse is not connected to Fleet yet');
  await expect(install).toHaveCount(0);

  await openPage(page, `${address}/settings/integrations`);
  await enterAccess(page);
  await openPage(page, `${address}/machines/${id}?tab=usage`);
  await expect(warning).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'usage-warning');
  await install.click();
  await expect(page).toHaveURL(/\/jobs\//);
});
