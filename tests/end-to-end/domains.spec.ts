import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { location, machine, role } from '../../src/server/database/schema';
import { savePorkbunKeys } from '../../src/server/integrations/porkbunAccess';
import { addAddressTo } from '../../src/server/machines/addresses';
import { databaseFileIn, parseWorkerSettings } from '../../src/server/settings';
import { changeRecords, readAllDomains } from '../../src/worker/domains/records';
import { exampleKeys, startFakePorkbun, type FakePorkbun } from '../fakePorkbun';
import type { RunningFleet } from '../startFleet';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  takeScreenshot,
  test,
} from './helpers';
import { work } from './playWorker';

let porkbun: FakePorkbun;
test.beforeEach(async () => {
  porkbun = await startFakePorkbun();
  porkbun.domains.push({ name: 'example.com', apiAccess: 1 });
});
test.afterEach(() => porkbun.stop());

// The page asks for a job once a second, and other work on this computer can slow the answer.
const jobTime = { timeout: 15_000 };
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).locator('visible=true');
const entry = (page: Page, text: string) =>
  page.getByRole('list', { name: 'Names' }).locator('> li').filter({ hasText: text });

function addMachines(database: Database) {
  const mainRole = database.select().from(role).where(eq(role.code, 'app')).get();
  const place = database.update(location).set({ inUse: true }).where(eq(location.unlocode, 'US NYC')).returning().get();
  if (!mainRole) throw new Error('The first roles are missing');
  const addresses = {
    copper: ['192.0.2.20', '192.0.2.21', '2001:db8::20', '100.64.0.20', 'fd7a:115c:a1e0::20'],
    silver: ['192.0.2.30'],
  };
  Object.entries(addresses).forEach(([name, ofMachine], index) => {
    const { id: machineId } = database
      .insert(machine)
      .values({
        name,
        identifier: `app0${index + 1}.nyc`,
        sequence: index + 1,
        kind: 'vps',
        lifecycle: 'active',
        primaryRoleId: mainRole.id,
        locationId: place.id,
      })
      .returning()
      .get();
    database.transaction((transaction) => {
      for (const address of ofMachine) {
        const label = address === '192.0.2.21' ? 'Client site' : null;
        addAddressTo(transaction, { machineId, address, label, hosting: 'provider' });
      }
    });
  });
}

const workerEnvironment = () => ({
  FLEET_SECRET_KEY: 'a1'.repeat(32),
  FLEET_BASE_DOMAIN: 'example.dev',
  FLEET_PORKBUN_ADDRESS: porkbun.address,
});

type StartOwnFleet = (options: {
  installer: boolean;
  prepare: (database: Database) => void;
  environment: Record<string, string>;
}) => Promise<RunningFleet>;

/** With two machines, the keys of Porkbun and one reading of the domains. */
async function startWithDomains(startOwnFleet: StartOwnFleet) {
  const fleet = await startOwnFleet({
    installer: true,
    prepare: addMachines,
    environment: { FLEET_PORKBUN_ADDRESS: porkbun.address },
  });
  const settings = parseWorkerSettings({ FLEET_DATA_DIRECTORY: fleet.dataDirectory, ...workerEnvironment() });
  const database = openDatabase(databaseFileIn(fleet.dataDirectory));
  await savePorkbunKeys(database, settings, exampleKeys, 'owner@example.dev');
  database.$client.close();
  return fleet;
}

/** Does the next job as the worker would, against the fake Porkbun. */
const runJob = ({ dataDirectory }: RunningFleet) =>
  work(dataDirectory, { read_domains: readAllDomains, change_records: changeRecords }, workerEnvironment());

let nextId = 9000;
const addRecord = (type: string, name: string, content: string, prio = '0') => {
  const record = { id: String(nextId++), type, name, content, ttl: '600', prio };
  porkbun.records.push(record);
  return record;
};

async function expectToFit(page: Page) {
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
}

/** Opens the page of example.com after Managed was turned on there. */
async function openManaged(page: Page, fleet: RunningFleet) {
  await openPage(page, `${fleet.address}/domains`);
  await button(page, 'Read now').click();
  await expect(page.getByText('Fleet reads the domains now')).toBeVisible();
  await runJob(fleet);
  await page.getByRole('switch', { name: 'Manage example.com' }).click(jobTime);
  await expect(page.getByRole('switch', { name: 'Manage example.com' })).toBeChecked();
  await runJob(fleet);
  await expect(page.getByText(/\d records?, read on/)).toHaveCount(2, jobTime);
  await page.getByRole('link', { name: 'example.com', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Names' })).toBeVisible();
}

test('says that Porkbun is not set up', async ({ page }) => {
  await openPage(page, '/domains');
  await expect(page.getByText('Porkbun is not set up')).toBeVisible();
  await expect(page.getByText('Fleet has not asked Porkbun yet')).toBeVisible();
  await expect(button(page, 'Read now')).toHaveCount(0);
  await expectToFit(page);
});

test('shows a missing domain as a missing page', async ({ page }) => {
  await openPage(page, '/domains/nothing.example.com');
  await expect(page.getByText('Names')).toHaveCount(0);
});

test('lists the domains, and the records of a managed one with their machines', async ({ page, startOwnFleet }) => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  addRecord('AAAA', 'photos.example.com', '2001:db8::20');
  addRecord('A', 'old.example.com', '203.0.113.9');
  addRecord('MX', 'example.com', 'mail.example.net', '10');
  addRecord('TXT', 'example.com', `v=spf1 ${'include:mail.example.net '.repeat(8)}-all`);
  addRecord('NS', 'example.com', 'maceio.porkbun.com');
  const fleet = await startWithDomains(startOwnFleet);
  await openManaged(page, fleet);
  const photos = entry(page, 'photos.example.com');
  await expect(photos).toHaveCount(1);
  await expect(photos).toContainText('192.0.2.20');
  await expect(photos).toContainText('2001:db8::20');
  await expect(photos.getByRole('link', { name: 'copper' })).toHaveCount(2);
  await expect(photos).toContainText('Not managed by Fleet');
  await expect(entry(page, 'old.example.com')).toContainText('No machine in Fleet has this address');
  const others = page.getByRole('list', { name: 'Other records' }).locator('> li');
  await expect(others.filter({ hasText: 'mail.example.net' }).first()).toContainText('Email');
  await expect(others.filter({ hasText: 'maceio' })).toContainText('Never changed by Fleet');
  await expect(others.filter({ hasText: 'maceio' }).getByRole('button', { name: 'Manage in Fleet' })).toHaveCount(0);
  await expectToFit(page);
  await takeScreenshot(page, 'domain');
  await page.getByRole('link', { name: 'All domains' }).click();
  await expect(page.getByText('1 to look at')).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'domains');
  expect(porkbun.changes).toEqual([]);
});

test('warns when the nameservers are not those of Porkbun', async ({ page, startOwnFleet }) => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  const checks = porkbun.preflight.checks.map((check) =>
    check.id === 'nameservers-ours' ? { ...check, ok: false } : check,
  );
  porkbun.preflight = { ...porkbun.preflight, checks };
  await openManaged(page, await startWithDomains(startOwnFleet));
  await expect(page.getByText('This domain does not use the nameservers of Porkbun')).toBeVisible();
  await expectToFit(page);
});

test('shows both values of a record that was changed outside, and does what the owner chooses', async ({
  page,
  startOwnFleet,
}) => {
  const record = addRecord('A', 'photos.example.com', '192.0.2.20');
  const fleet = await startWithDomains(startOwnFleet);
  await openManaged(page, fleet);
  const photos = entry(page, 'photos.example.com');
  await photos.getByRole('button', { name: 'Manage in Fleet' }).click();
  await page.getByRole('button', { name: 'Manage', exact: true }).click();
  await expect(photos).not.toContainText('Not managed by Fleet');

  const changeOutside = async (content: string) => {
    record.content = content;
    await button(page, 'Read now').click();
    await expect(page.getByText('Fleet reads the domains now').last()).toBeVisible();
    await runJob(fleet);
    await expect(photos).toContainText('was changed outside Fleet', jobTime);
    await expect(photos.getByRole('definition')).toContainText(['192.0.2.20', content]);
  };
  await changeOutside('203.0.113.9');
  await expectToFit(page);
  await takeScreenshot(page, 'domain-outside');
  await photos.getByRole('button', { name: 'Put the value of Fleet back' }).click();
  await expect(page).toHaveURL(/\/jobs\//);
  await runJob(fleet);
  await expect(page.getByText('203.0.113.9 → 192.0.2.20').first()).toBeAttached(jobTime);
  await page.getByRole('link', { name: 'example.com', exact: true }).click();
  await expect(photos).not.toContainText('was changed outside Fleet');

  await changeOutside('192.0.2.30');
  await photos.getByRole('button', { name: 'Keep what is at Porkbun' }).click();
  await expect(photos).not.toContainText('was changed outside Fleet');
  await expect(photos.getByRole('link', { name: 'silver' })).toBeVisible();
  expect(porkbun.changes).toEqual(['dns/edit']);
});
