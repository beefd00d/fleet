import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { dnsRecord, domain, job, location, machine, role, service, sshAccess } from '../../src/server/database/schema';
import { dokployReadAccess, dokploySetupAccess } from '../../src/server/dokploy/dokployAccess';
import { saveRegistration } from '../../src/server/dokploy/registration';
import { addAddressTo } from '../../src/server/machines/addresses';
import { databaseFileIn } from '../../src/server/settings';
import { testDokployKeys } from '../../src/worker/dokploy/testDokployKeys';
import { readOnlyKey, setupKey, startFakeDokploy, type FakeDokploy } from '../fakeDokploy';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  expectReadableText,
  openPage,
  takeScreenshot,
  test,
} from './helpers';
import { done, work } from './playWorker';

let dokploy: FakeDokploy;
test.beforeEach(async () => {
  dokploy = await startFakeDokploy();
});
test.afterEach(() => dokploy.stop());

// The page asks for a job once a second, and other work on this computer can slow the answer.
const jobTime = { timeout: 15_000 };

/** What the installer and the worker leave on a real central machine. */
function prepareEnvironment(directory: string) {
  mkdirSync(join(directory, 'status'), { recursive: true });
  const place = { address: dokploy.address, panelAddress: 'https://atlas.example.ts.net:8444' };
  writeFileSync(join(directory, 'status', 'dokploy.json'), JSON.stringify(place));
  return { FLEET_HOST_DIRECTORY: directory, FLEET_SECRET_KEY: 'a1'.repeat(32), FLEET_ADMIN_USER: 'alex' };
}

function addMachines(database: Database) {
  const mainRole = database.select().from(role).where(eq(role.code, 'app')).get();
  const place = database.update(location).set({ inUse: true }).where(eq(location.unlocode, 'US NYC')).returning().get();
  if (!mainRole) throw new Error('The first roles are missing');
  const addresses = { copper: ['192.0.2.20', '100.64.0.20'], silver: ['192.0.2.30', '100.64.0.30'] };
  return Object.entries(addresses).map(([name, ofMachine], index) => {
    const { id: machineId } = database
      .insert(machine)
      .values({
        name,
        identifier: `app0${index + 1}.nyc`,
        sequence: index + 1,
        kind: 'vps',
        lifecycle: 'active',
        manageLevel: 'manage',
        primaryRoleId: mainRole.id,
        locationId: place.id,
      })
      .returning()
      .get();
    database.transaction((transaction) => {
      for (const address of ofMachine) {
        addAddressTo(transaction, { machineId, address, label: null, hosting: 'provider' });
      }
    });
    const access = { host: ofMachine[1] ?? '', port: 5822, username: 'alex', method: 'fleet_key' } as const;
    const hostKey = 'ssh-ed25519 AAAAexample';
    database
      .insert(sshAccess)
      .values({ machineId, ...access, hostKey, status: 'working' })
      .run();
    return machineId;
  });
}

/** Plays the worker for the next job, once the page has made it. */
async function workOnNext(
  dataDirectory: string,
  steps: Parameters<typeof work>[1],
  environment: Record<string, string>,
) {
  const database = openDatabase(databaseFileIn(dataDirectory));
  const countQueued = () => database.$count(job, eq(job.status, 'queued'));
  await expect.poll(countQueued, jobTime).toBe(1);
  database.$client.close();
  await work(dataDirectory, steps, environment);
}

test('the keys of Dokploy are entered, tested, and replaced', async ({ page, startOwnFleet }, testInfo) => {
  const environment = prepareEnvironment(testInfo.outputPath('host'));
  const { address, dataDirectory } = await startOwnFleet({ installer: true, environment });
  const playWorker = () => workOnNext(dataDirectory, { test_dokploy_keys: testDokployKeys }, environment);
  await openPage(page, `${address}/settings/integrations`);
  const card = page.getByTestId('dokploy');
  await expect(card.getByRole('link', { name: /Dokploy panel/ })).toHaveAttribute(
    'href',
    'https://atlas.example.ts.net:8444',
  );
  await card.getByLabel('Read-only key').fill(setupKey);
  await card.getByLabel('Key for setups').fill(setupKey);
  await card.getByRole('button', { name: 'Test and save' }).click();
  await playWorker();
  await expect(card.getByText('The read-only key can change things in Dokploy')).toBeVisible(jobTime);
  await expect(page.getByTestId('dokploy-state')).toHaveText('Not set');
  await card.getByLabel('Read-only key').fill(readOnlyKey);
  await card.getByRole('button', { name: 'Test and save' }).click();
  await playWorker();
  await expect(page.getByTestId('dokploy-state')).toHaveText('Working', jobTime);

  await openPage(page, address);
  const panel = page.getByTestId('getting-started');
  await expect(panel.getByRole('link', { name: 'Log servers' })).toBeVisible();
  await expect(panel.getByRole('link', { name: 'Dokploy' })).toHaveCount(0);
  await openPage(page, `${address}/settings/integrations`);
  await expect(page.getByTestId('dokploy-state')).toHaveText('Working');
  await expect(page.getByLabel('Key for setups')).toHaveValue('');
  expect(await page.content()).not.toContain(setupKey);
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
  await page.getByTestId('dokploy').getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByTestId('dokploy-state')).toHaveText('Not set');
});

test('a machine is prepared for Dokploy from its page, and again after it got another address', async ({
  page,
  startOwnFleet,
}, testInfo) => {
  const environment = prepareEnvironment(testInfo.outputPath('host'));
  let copper = '';
  const { address, dataDirectory } = await startOwnFleet({
    environment,
    prepare: (database) => {
      [copper = ''] = addMachines(database);
    },
  });
  await openPage(page, `${address}/machines/${copper}`);
  const section = page.getByRole('region', { name: 'Dokploy' });
  await expect(section.getByText('Dokploy is not connected to Fleet yet')).toBeVisible();
  await expect(section.getByRole('button')).toHaveCount(0);

  await openPage(page, `${address}/settings/integrations`);
  const card = page.getByTestId('dokploy');
  await card.getByLabel('Read-only key').fill(readOnlyKey);
  await card.getByLabel('Key for setups').fill(setupKey);
  await card.getByRole('button', { name: 'Test and save' }).click();
  await workOnNext(dataDirectory, { test_dokploy_keys: testDokployKeys }, environment);
  await expect(page.getByTestId('dokploy-state')).toHaveText('Working', jobTime);

  await openPage(page, `${address}/machines/${copper}`);
  await section.getByRole('button', { name: 'Prepare for Dokploy' }).click();
  await expect(page).toHaveURL(/\/jobs\//);
  await workOnNext(dataDirectory, { dokploy: done }, environment);
  await expect(page.getByText('Prepare the machine for Dokploy').first()).toBeVisible();

  const database = openDatabase(databaseFileIn(dataDirectory));
  saveRegistration(database, copper, {
    serverId: 'server-1',
    address: '100.64.0.19',
    loginKey: 'ssh-ed25519 SHA256:example',
  });
  database.$client.close();
  await openPage(page, `${address}/machines/${copper}`);
  await expect(section.getByText('Dokploy still has an earlier address for this machine')).toBeVisible();
  await expect(section.getByText('100.64.0.20')).toBeVisible();
  await expect(section.getByRole('button', { name: 'Prepare it again' })).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'machine-dokploy');
});

test('a setup that ended without Dokploy says so on its page and on that of the machine', async ({
  page,
  startOwnFleet,
}, testInfo) => {
  const environment = prepareEnvironment(testInfo.outputPath('host'));
  let copper = '';
  let jobId = '';
  const { address, dataDirectory } = await startOwnFleet({
    environment,
    prepare: (database) => {
      [copper = ''] = addMachines(database);
      const parameters = { optionalStepProblems: { dokploy: 'Dokploy cannot be reached' } };
      jobId = database
        .insert(job)
        .values({ type: 'set_up_machine', machineId: copper, status: 'succeeded', finishedAt: new Date(), parameters })
        .returning()
        .get().id;
    },
  });
  const settings = { ...environment, FLEET_DATA_DIRECTORY: dataDirectory };
  dokployReadAccess.save(settings, { address: dokploy.address, key: readOnlyKey });
  dokploySetupAccess.save(settings, { address: dokploy.address, key: setupKey });
  await openPage(page, `${address}/jobs/${jobId}`);
  const note = page
    .getByRole('alert')
    .filter({ hasText: 'Done, but without this step: Prepare the machine for Dokploy' });
  await expect(note).toContainText('Dokploy cannot be reached');
  await expectReadableText(page);
  await note.getByRole('link').click();
  const warning = page.getByRole('alert').filter({ hasText: 'The setup could not prepare this machine for Dokploy' });
  await expect(warning).toContainText('Dokploy cannot be reached');
  await expect(warning.getByRole('button', { name: 'Prepare for Dokploy' })).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectReadableText(page);
});

test('records and monitors are suggested for the domains in Dokploy, and nothing is made by itself', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet({
    prepare: (database) => {
      const [copper = '', silver = ''] = addMachines(database);
      const now = new Date();
      const { id: domainId } = database
        .insert(domain)
        .values({ name: 'example.com', provider: 'porkbun', managed: true, lastSyncedAt: now })
        .returning()
        .get();
      database
        .insert(dnsRecord)
        .values({ domainId, type: 'A', name: 'blog', content: '192.0.2.30', owner: 'external' })
        .run();
      database
        .insert(dnsRecord)
        .values({ domainId, type: 'CNAME', name: 'www', content: 'blog.example.com', owner: 'external' })
        .run();
      database
        .insert(service)
        .values({
          machineId: copper,
          source: 'dokploy',
          externalId: 'application-1',
          name: 'site',
          type: 'application',
          domains: ['blog.example.com', 'shop.example.com', 'www.example.com'],
          lastSeenAt: now,
        })
        .run();
      database.update(machine).set({ isCentral: true }).where(eq(machine.id, silver)).run();
    },
  });
  await openPage(page, `${address}/domains`);
  await expect(page.getByText("3 names in Dokploy do not point at the service's machine")).toBeVisible();
  await expect(page.getByText('blog.example.com points at silver, but site runs on copper')).toBeVisible();
  await expect(page.getByText('It is an alias')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Point www.example.com at copper' })).toHaveCount(0);
  await expectNoSidewaysScrolling(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'domains-dokploy');
  await page.getByRole('link', { name: 'Point shop.example.com at copper' }).click();
  await expect(page).toHaveURL(/\/domains\/point/);
  await expect(page.getByText('copper').first()).toBeVisible();

  await openPage(page, `${address}/uptime`);
  await page.getByRole('button', { name: 'Add monitor' }).click();
  await page.getByRole('combobox', { name: 'Suggestions' }).click();
  await expect(page.getByTitle(/shop\.example\.com/).first()).toBeVisible();
});
