import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { location, machine, machineAddress, role } from '../../src/server/database/schema';
import { publishMachineNames } from '../../src/server/dns/machineNames';
import { savePorkbunKeys } from '../../src/server/integrations/porkbunAccess';
import { databaseFileIn, parseWorkerSettings } from '../../src/server/settings';
import { succeeded } from '../../src/worker/jobContext';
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
import { addFleetKeys, done, showHostKey, work } from './playWorker';

let porkbun: FakePorkbun;
test.beforeEach(async () => {
  porkbun = await startFakePorkbun();
});
test.afterEach(() => porkbun.stop());

const actor = 'owner@example.dev';
const secretKey = 'a1'.repeat(32);
// The page asks for the job once a second, and other work on this computer can slow the answer.
const jobTime = { timeout: 15_000 };
const names = (page: Page) => page.getByRole('region', { name: 'DNS names' });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).locator('visible=true');

/** With one address of each family, unless the test gives others. */
function addMachine(database: Database, addresses: [address: string, scope: 'public' | 'private' | 'tailnet'][]) {
  const [primaryRole] = database.select().from(role).where(eq(role.code, 'app')).all();
  const [place] = database
    .update(location)
    .set({ inUse: true })
    .where(eq(location.unlocode, 'US NYC'))
    .returning()
    .all();
  if (!primaryRole || !place) throw new Error('The first roles and locations are missing');
  const { id: machineId } = database
    .insert(machine)
    .values({
      name: 'copper',
      identifier: 'app01.nyc',
      sequence: 1,
      kind: 'vps',
      lifecycle: 'draft',
      primaryRoleId: primaryRole.id,
      locationId: place.id,
    })
    .returning()
    .get();
  database
    .insert(machineAddress)
    .values(
      addresses.map(([address, scope]) => ({
        machineId,
        address,
        scope,
        family: address.includes(':') ? ('ipv6' as const) : ('ipv4' as const),
        source: 'entered' as const,
        isPrimary: true,
        firstSeenAt: new Date(),
      })),
    )
    .run();
  addFleetKeys(database);
}
const addPublicMachine = (database: Database) =>
  addMachine(database, [
    ['192.0.2.20', 'public'],
    ['2001:db8::20', 'public'],
  ]);

/** Runs something in the database of a Fleet, with the settings that its worker would have. */
async function withFleet(
  { dataDirectory }: RunningFleet,
  run: (database: Database, settings: ReturnType<typeof parseWorkerSettings>) => Promise<unknown>,
) {
  const database = openDatabase(databaseFileIn(dataDirectory));
  try {
    await run(
      database,
      parseWorkerSettings({
        FLEET_DATA_DIRECTORY: dataDirectory,
        FLEET_SECRET_KEY: secretKey,
        FLEET_BASE_DOMAIN: 'example.dev',
        FLEET_PORKBUN_ADDRESS: porkbun.address,
      }),
    );
  } finally {
    database.$client.close();
  }
}
const saveKeys = (fleet: RunningFleet) =>
  withFleet(fleet, (database, settings) => savePorkbunKeys(database, settings, exampleKeys, actor));

const environment = () => ({ FLEET_PORKBUN_ADDRESS: porkbun.address });

async function openReview(page: Page, { address, dataDirectory }: RunningFleet, isOnTailnet = false) {
  await openPage(page, address);
  await page.getByRole('link', { name: 'copper', exact: true }).locator('visible=true').click();
  await button(page, 'Set up').click();
  // Tailscale SSH needs no login.
  if (!isOnTailnet) await page.getByLabel('Password', { exact: true }).fill('correct horse');
  await button(page, 'Continue').click();
  await expect(page.getByText(/^Connecting to/)).toBeVisible();
  await work(dataDirectory, { read_host_key: showHostKey() });
  await expect(page.getByTestId('fingerprint')).toBeVisible(jobTime);
  await button(page, 'Continue').click();
  await expect(page.getByText(/^Logging in to/)).toBeVisible();
  await work(dataDirectory, { test_login: done });
  await expect(button(page, 'Set up copper')).toBeVisible(jobTime);
}

async function expectToFit(page: Page) {
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
}

const addForeign = (type: string, name: string, content: string) =>
  porkbun.records.push({ id: `9${porkbun.records.length}`, type, name: `${name}.example.dev`, content, ttl: '600' });

test('shows new names, one that is right already and one that is in the way', async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({ installer: true, prepare: addPublicMachine, environment: environment() });
  await saveKeys(fleet);
  addForeign('AAAA', 'copper', '2001:db8::20');
  await openReview(page, fleet);
  await expect(names(page).getByRole('term')).toHaveText([
    /New.*A copper\.example\.dev/,
    /Unchanged.*AAAA copper\.example\.dev/,
    /New.*CNAME app01\.nyc\.example\.dev/,
  ]);
  await expect(names(page)).toContainText('was not created by Fleet');
  await expectToFit(page);
  await takeScreenshot(page, 'names-new');

  addForeign('A', 'copper', '203.0.113.7');
  await button(page, 'Change the connection').click();
  await openReview(page, fleet);
  await expect(names(page)).toContainText('An existing record conflicts');
  await expect(names(page)).toContainText('Fleet wants 192.0.2.20');
  await expect(names(page)).toContainText('The setup stops at this step');
  await expectToFit(page);
  await takeScreenshot(page, 'names-in-the-way');
  porkbun.records.pop();
  await names(page).getByRole('button', { name: 'Check again' }).click();
  await expect(names(page)).not.toContainText('An existing record conflicts');
  expect(porkbun.changes).toEqual([]);
  expect(await page.content()).not.toContain(exampleKeys.secretKey);
  expect(fleet.output()).not.toContain(exampleKeys.secretKey);
});

test('shows names that change, and what Fleet leaves alone', async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({ installer: true, prepare: addPublicMachine, environment: environment() });
  await saveKeys(fleet);
  await withFleet(fleet, async (database, settings) => {
    const machineId = database.select().from(machine).get()?.id ?? '';
    await publishMachineNames(database, settings, { machineId, actor });
    const isIpv4 = eq(machineAddress.family, 'ipv4');
    database.update(machineAddress).set({ address: '192.0.2.21' }).where(isIpv4).run();
    database.delete(machineAddress).where(eq(machineAddress.family, 'ipv6')).run();
  });
  await openReview(page, fleet);
  await expect(names(page)).toContainText('192.0.2.20 → 192.0.2.21');
  await expect(names(page).getByRole('term')).toHaveText([/Changed.*A/, /Unchanged.*CNAME/, /Removed.*AAAA/]);
  await expectToFit(page);
  await takeScreenshot(page, 'names-change');
});

test('lets the setup start while Porkbun is silent', async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({ installer: true, prepare: addPublicMachine, environment: environment() });
  await saveKeys(fleet);
  porkbun.delayMilliseconds = 60_000;
  await openReview(page, fleet);
  await expect(names(page)).toContainText('Checking the current DNS records');
  await expect(button(page, 'Set up copper')).toBeEnabled();
  await takeScreenshot(page, 'names-loading');
  await expect(names(page)).toContainText('Porkbun does not respond', jobTime);
  await expect(names(page)).toContainText('You can continue');
  await expectToFit(page);
  await takeScreenshot(page, 'names-no-answer');
  await names(page).getByRole('button', { name: 'Check again' }).click();
  await button(page, 'Set up copper').click();
  // Sooner than Porkbun could answer.
  await expect(page).toHaveURL(/\/jobs\//, { timeout: 5000 });
});

test('says why there will be no names', async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({
    installer: true,
    prepare: (database) =>
      addMachine(database, [
        ['10.0.0.20', 'private'],
        ['100.64.0.20', 'tailnet'],
      ]),
    environment: environment(),
  });
  const steps = page.getByRole('list', { name: 'Steps' }).getByRole('listitem');
  await openReview(page, fleet, true);
  await expect(steps.filter({ hasText: 'Create the DNS names' })).toContainText('Porkbun is not set up');
  await expect(names(page)).toHaveCount(0);
  await takeScreenshot(page, 'names-no-key');

  await saveKeys(fleet);
  await openReview(page, fleet, true);
  await expect(names(page)).toContainText('Fleet does not know a public address of this machine, only private ones');
  await expectToFit(page);
  await takeScreenshot(page, 'names-private-address');
});

test('says that the key cannot see the domain', async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({
    installer: true,
    prepare: addPublicMachine,
    environment: { ...environment(), FLEET_BASE_DOMAIN: 'example.com' },
  });
  await saveKeys(fleet);
  await openReview(page, fleet);
  await expect(names(page)).toContainText('This key may not be used for the domain');
  await expect(names(page)).toContainText('The setup stops at this step');
  await expectToFit(page);
  await takeScreenshot(page, 'names-refused');
});

test('shows the names that follow a new identifier, and changes them after saving', async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({ installer: true, prepare: addPublicMachine, environment: environment() });
  await saveKeys(fleet);
  await openPage(page, fleet.address);
  await page.getByRole('link', { name: 'copper', exact: true }).locator('visible=true').click();
  const form = page.getByRole('dialog', { name: 'Change role or location' });
  const question = page.getByRole('dialog', { name: 'Change copper?' });
  const review = async () => {
    await button(page, 'Change role or location').click();
    await form.getByRole('radio', { name: /Storage and backups/ }).check();
    await expect(form.getByTestId('identifier')).toHaveText('sto01.nyc');
    await form.getByRole('button', { name: 'Review changes' }).click();
  };
  await review();
  await expect(names(page)).toContainText('Fleet has not created any DNS names for this machine');
  await question.getByRole('button', { name: 'Cancel' }).click();
  await form.getByRole('button', { name: 'Close' }).click();

  await withFleet(fleet, (database, settings) =>
    publishMachineNames(database, settings, { machineId: database.select().from(machine).get()?.id ?? '', actor }),
  );
  await review();
  await expect(names(page).getByRole('term')).toHaveText([
    /Unchanged.*A copper/,
    /Unchanged.*AAAA copper/,
    /New.*CNAME sto01\.nyc\.example\.dev/,
    /Removed.*CNAME app01\.nyc\.example\.dev/,
  ]);
  await expect(names(page)).toContainText('A job makes these changes after you save');
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'names-new-identifier');
  await question.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.ant-page-header-heading')).toContainText('sto01.nyc');
  await work(fleet.dataDirectory, {
    dns: async ({ job }) => {
      expect(job.type).toBe('update_names');
      await withFleet(fleet, (database, settings) =>
        publishMachineNames(database, settings, { machineId: job.machineId ?? '', actor }),
      );
      return succeeded;
    },
  });
  // Also proves that it was that job, because no other one would have got this far.
  expect(porkbun.records.map(({ name }) => name)).toEqual([
    'copper.example.dev',
    'copper.example.dev',
    'sto01.nyc.example.dev',
  ]);
});
