import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { dnsRecord, job as jobTable, location, machine, machineAddress, role } from '../../src/server/database/schema';
import { savePorkbunKeys } from '../../src/server/integrations/porkbunAccess';
import { addAddressTo } from '../../src/server/machines/addresses';
import { databaseFileIn, parseWorkerSettings } from '../../src/server/settings';
import { changeRecords, readAllDomains } from '../../src/worker/domains/records';
import { exampleKeys, startFakePorkbun, type FakePorkbun } from '../fakePorkbun';
import { saveJobParameters } from '../../src/server/jobs/jobParameters';
import type { ServiceCheck } from '../../src/shared';
import { lookAgainIn, succeeded, type Step } from '../../src/worker/jobContext';
import type { RunningFleet } from '../startFleet';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectReadableText,
  expectNoSidewaysScrolling,
  openPage,
  openTab,
  takeScreenshot,
  test,
} from './helpers';
import { done, work } from './playWorker';

let porkbun: FakePorkbun;
test.beforeEach(async () => {
  waitForDns = done;
  porkbun = await startFakePorkbun();
  porkbun.domains.push({ name: 'example.com', apiAccess: 1 });
});
test.afterEach(() => porkbun.stop());

// The page asks for a job once a second, and other work on this computer can slow the answer.
const jobTime = { timeout: 15_000 };
/** Longer than a test, so that the job does not look again in it. */
const longWait = 10 * 60_000;
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).locator('visible=true');
/** A table on a computer and a list on a phone. */
const others = (page: Page) =>
  page.locator('tr[data-row-key], ul[aria-label="Other records"] > li').locator('visible=true');
const entry = (page: Page, text: string) =>
  page.getByRole('list', { name: 'Names' }).locator('> li').filter({ hasText: text });

function addMachines(database: Database) {
  const mainRole = database.select().from(role).where(eq(role.code, 'app')).get();
  const place = database.update(location).set({ inUse: true }).where(eq(location.unlocode, 'US NYC')).returning().get();
  if (!mainRole) throw new Error('The first roles are missing');
  const addresses = {
    copper: ['192.0.2.20', '192.0.2.21', '2001:db8::20', '100.64.0.20', 'fd7a:115c:a1e0::20'],
    silver: ['192.0.2.30'],
    attic: ['100.64.0.50'],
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
  work(
    dataDirectory,
    {
      read_domains: readAllDomains,
      change_records: changeRecords,
      check_service: checkService,
      wait_for_dns: (context) => waitForDns(context),
      test_site: done,
    },
    workerEnvironment(),
  );

/** What the check of the worker found. It asks real addresses, so a test only plays it. */
let found: ServiceCheck;
const checkService: Step = ({ database, job }) => {
  database.transaction((transaction) => saveJobParameters(transaction, job.id, { checkResult: found }));
  return Promise.resolve(succeeded);
};

/** The worker asks real DNS servers, so a test plays that too. */
let waitForDns: Step = done;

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

/** Opens the records of example.com after Managed was turned on there. */
async function openManaged(page: Page, fleet: RunningFleet) {
  await openPage(page, `${fleet.address}/domains?tab=domains`);
  await button(page, 'Read now').click();
  await expect(page.getByText('Fleet is reading the domains')).toBeVisible();
  await runJob(fleet);
  await page.getByRole('switch', { name: 'Manage example.com' }).click(jobTime);
  await expect(page.getByRole('switch', { name: 'Manage example.com' })).toBeChecked();
  await runJob(fleet);
  await expect(page.getByText(/\d records?, read on/)).toHaveCount(2, jobTime);
  await page.getByRole('link', { name: 'example.com', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Names' })).toBeVisible();
}

test('says that Porkbun is not set up', async ({ page }) => {
  await openPage(page, '/domains?tab=domains');
  await expect(page.getByText('Porkbun is not set up')).toBeVisible();
  await expect(page.getByText('Fleet has not contacted Porkbun yet')).toBeVisible();
  await expect(button(page, 'Read now')).toHaveCount(0);
  await expectToFit(page);
});

test('can be read in light and dark', async ({ page, startOwnFleet }) => {
  const photos = addRecord('A', 'photos.example.com', '192.0.2.20');
  addRecord('AAAA', 'photos.example.com', '2001:db8::20');
  addRecord('A', 'old.example.com', '203.0.113.9');
  addRecord('A', 'old.example.com', '203.0.113.10');
  for (const type of ['CNAME', 'ALIAS', 'TXT', 'NS', 'SRV', 'CAA', 'SOA', 'HTTPS']) {
    addRecord(type, `${type.toLowerCase()}.example.com`, 'a value');
  }
  addRecord('MX', 'example.com', 'mail.example.net', '10');
  const fleet = await startWithDomains(startOwnFleet);
  await openManaged(page, fleet);
  await entry(page, 'photos.example.com').getByRole('button', { name: 'Manage in Fleet' }).click();
  await page.getByRole('button', { name: 'Manage', exact: true }).click();
  await expect(entry(page, 'photos.example.com')).not.toContainText('Not managed');
  photos.content = '192.0.2.99';
  await openTab(page, 'Domains');
  await button(page, 'Read now').click();
  await expect(page.getByText('Fleet is reading the domains')).toBeVisible();
  await runJob(fleet);
  await expect(page.getByRole('link', { name: '3 to review' })).toBeVisible(jobTime);
  await expectReadableText(page);
  await openTab(page, 'Names');
  await expectReadableText(page);
  await takeScreenshot(page, 'readable-names');
  await page.getByRole('link', { name: 'copper' }).hover();
  await expectReadableText(page);
  await entry(page, 'photos.example.com').getByRole('button', { name: 'Keep' }).click();
  await page.getByRole('button', { name: 'More for photos.example.com' }).click();
  const deleteEntry = page.getByRole('menuitem', { name: 'Delete' });
  await expectReadableText(page);
  await page.mouse.move(0, 0);
  await page.keyboard.press('Tab');
  await page.keyboard.press('ArrowUp');
  await expect(deleteEntry).toHaveClass(/ant-dropdown-menu-item-active/);
  await expectReadableText(page);
  await deleteEntry.hover();
  await expectReadableText(page);
  await deleteEntry.click();
  const deletion = page.getByRole('dialog', { name: /^Delete A and AAAA/ });
  await expectReadableText(page);
  await deletion.getByRole('button', { name: 'Delete' }).hover();
  await expectReadableText(page);
  await deletion.getByRole('button', { name: 'Cancel' }).click();
  await expect(deletion).toBeHidden();
  await openTab(page, 'Other records');
  await button(page, 'Show all types').click();
  await expect(others(page)).toHaveCount(9);
  await expectReadableText(page);
  await takeScreenshot(page, 'readable-others');
  await button(page, 'Add a record').click();
  const dialog = page.getByRole('dialog', { name: 'Add a record' });
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByText('This is no value for a record of type CNAME')).toBeVisible();
  // The mouse is over the button.
  await expectReadableText(page);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  await openTab(page, 'History');
  await expect(page.getByRole('list', { name: 'History' })).toBeVisible();
  await expect(
    page.getByText('When a domain has more than 60 changes, older ones may not be shown here'),
  ).toBeVisible();
  await expectReadableText(page);
  await page.goto(`${fleet.address}/domains/point`);
  await expect(page.getByText('Where should it be reachable?')).toBeVisible();
  await expectReadableText(page);
});

test('says that it does not know a domain in the address of the page', async ({ page }) => {
  await openPage(page, '/domains?domains=nothing.example.com');
  await expect(page.getByText('Unknown domain: nothing.example.com')).toBeVisible();
  await expect(page.getByText('Fleet has not contacted Porkbun yet')).toBeVisible();
});

test('lists the domains, and the records of a managed one with their machines', async ({ page, startOwnFleet }) => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  addRecord('AAAA', 'photos.example.com', '2001:db8::20');
  addRecord('A', 'old.example.com', '203.0.113.9');
  addRecord('A', 'older.example.com', '203.0.113.10');
  addRecord('AAAA', 'older.example.com', '2001:db8::10');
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
  await expect(photos).toContainText('Not managed');
  // Short beside each record, and the risk once for all of them.
  await expect(page.getByText('No machine in Fleet has this address', { exact: true })).toHaveCount(3);
  await expect(page.getByText(/could run a site under your name/)).toHaveCount(1);
  await expect(page.getByRole('alert').filter({ hasText: '3 records point at addresses' })).toBeVisible();
  await photos.getByText('192.0.2.20').hover();
  await expect(page.getByRole('tooltip')).toContainText('copper: Public, primary. rDNS: unknown.');
  await page.mouse.move(0, 0);
  await expectToFit(page);
  await takeScreenshot(page, 'domain');
  const search = page.getByRole('searchbox', { name: 'Search names, addresses and machines' });
  await search.fill('COPPER photos');
  await expect(page.getByRole('list', { name: 'Names' }).locator('> li')).toHaveCount(1);
  await search.fill('nothing like this');
  await expect(page.getByText('No names match this search')).toBeVisible();

  await openTab(page, 'Other records');
  await expect(page).toHaveURL(/tab=others/);
  await expect(others(page)).toHaveCount(2);
  await expect(others(page).filter({ hasText: 'mail.example.net' }).first()).toContainText('Email');
  await expect(page.getByText('Not shown: 1 record of type NS')).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'domain-others');
  await page.getByRole('searchbox', { name: 'Search names and values' }).fill('spf1');
  await expect(others(page)).toHaveCount(1);
  await page.getByRole('searchbox', { name: 'Search names and values' }).fill('');
  await button(page, 'Show all types').click();
  await expect(others(page)).toHaveCount(3);
  const nameserver = others(page).filter({ hasText: 'maceio' });
  await expect(nameserver).toContainText('Never changed by Fleet');
  await expect(nameserver.getByRole('button', { name: 'Manage in Fleet' })).toHaveCount(0);
  // Taking a type away in the filter says so again.
  await page.getByLabel('Types').click();
  await page.locator('.ant-select-item-option', { hasText: 'TXT' }).locator('visible=true').click();
  await expect(others(page)).toHaveCount(2);
  await expect(page.getByText('Not shown: 1 record of type TXT')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(page.getByRole('tab', { name: 'Other records' })).toHaveAttribute('aria-selected', 'true');
  await expect(others(page)).toHaveCount(2);

  await openTab(page, 'History');
  await expect(page.getByText('Fleet has not changed anything here yet')).toBeVisible();
  await openTab(page, 'Domains');
  await expectToFit(page);
  await takeScreenshot(page, 'domains');
  await page.getByRole('link', { name: '3 to review' }).click();
  await expect(photos).toBeVisible();
  expect(porkbun.changes).toEqual([]);
});

test('shows several domains at once in pages, and only the chosen ones', async ({ page, startOwnFleet }, {
  project,
}) => {
  porkbun.domains.push({ name: 'example.dev', apiAccess: 1 });
  addRecord('A', 'photos.example.com', '192.0.2.20');
  addRecord('A', 'wiki.example.dev', '203.0.113.9');
  for (let index = 1; index <= 60; index += 1) {
    const number = String(index).padStart(2, '0');
    addRecord('TXT', `text${number}.example.com`, `value ${number}`);
  }
  addRecord('TXT', 'example.dev', 'the last one');
  const fleet = await startWithDomains(startOwnFleet);
  await openManaged(page, fleet);
  await expect(entry(page, 'wiki.example.dev')).toHaveCount(0);
  await expect(page.getByText(/could run a site under your name/)).toHaveCount(0);

  await page.getByRole('combobox', { name: 'Show only these domains' }).click();
  await page.locator('.ant-select-item-option', { hasText: 'example.com' }).click();
  await page.keyboard.press('Escape');
  await expect(page).not.toHaveURL(/domains=/);
  await expect(entry(page, 'photos.example.com')).toHaveCount(1);
  await expect(entry(page, 'wiki.example.dev')).toHaveCount(1);
  await expect(page.getByText(/could run a site under your name/)).toHaveCount(1);

  await openTab(page, 'Other records');
  await expect(others(page)).toHaveCount(50);
  await expectToFit(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'domains-others');
  await page.getByRole('listitem', { name: '2', exact: true }).locator('visible=true').click();
  await expect(others(page)).toHaveCount(11);
  await expect(others(page).filter({ hasText: 'the last one' })).toHaveCount(1);
  // The search looks in all pages, and starts at the first one.
  await page.getByRole('searchbox', { name: 'Search names and values' }).fill('text0');
  await expect(others(page)).toHaveCount(9);
  await page.getByRole('searchbox', { name: 'Search names and values' }).fill('');
  await expect(others(page)).toHaveCount(50);
  const domainHeader = page.getByRole('columnheader', { name: 'Domain', exact: true });
  if (project.name.startsWith('computer')) {
    await page.getByRole('listitem', { name: '2', exact: true }).locator('visible=true').click();
    await expect(others(page)).toHaveCount(11);
    await domainHeader.click();
    await domainHeader.click();
    await expect(others(page).first()).toContainText('the last one');
  }

  await button(page, 'Add a record').click();
  const dialog = page.getByRole('dialog', { name: 'Add a record' });
  await dialog.getByRole('textbox', { name: 'Value' }).fill('shop.example.net');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.locator('.ant-form-item-explain').getByText('Choose a domain')).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Name' }).fill('shop.example.com');
  await choose(page, 'Domain', 'example.dev');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByText('This name belongs to example.com, but example.dev is selected')).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  // Nothing of that is left when the form opens again for another domain.
  await page.getByRole('combobox', { name: 'Show only these domains' }).click();
  await page.locator('.ant-select-item-option', { hasText: 'example.com' }).locator('visible=true').click();
  await page.keyboard.press('Escape');
  await button(page, 'Add a record').click();
  await expect(dialog.getByTitle('example.com', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Name' })).toHaveValue('');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(button(page, 'Add a record')).toBeFocused();
  await page.getByRole('button', { name: 'clear' }).first().click();

  await openTab(page, 'Names');
  await page.getByRole('link', { name: 'Point a name at a machine' }).click();
  await choose(page, 'Domain', 'example.dev');
  await expect(page.getByText('Leave it empty for example.dev itself')).toBeVisible();
  await page.getByRole('link', { name: 'Back to Domains' }).click();
  await expect(entry(page, 'photos.example.com')).toHaveCount(1);
  await expect(entry(page, 'wiki.example.dev')).toHaveCount(1);
  await expectToFit(page);
});

test('warns when the nameservers are not those of Porkbun', async ({ page, startOwnFleet }) => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  const checks = porkbun.preflight.checks.map((check) =>
    check.id === 'nameservers-ours' ? { ...check, ok: false } : check,
  );
  porkbun.preflight = { ...porkbun.preflight, checks };
  await openManaged(page, await startWithDomains(startOwnFleet));
  await expect(page.getByText("Not using Porkbun's nameservers: example.com")).toBeVisible();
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
  await expect(photos).not.toContainText('Not managed');

  const changeOutside = async (content: string) => {
    record.content = content;
    await button(page, 'Read now').click();
    await expect(page.getByText('Fleet is reading the domains').last()).toBeVisible();
    await runJob(fleet);
    await expect(photos).toContainText('was changed outside Fleet', jobTime);
    await expect(page.getByText('1 record was changed or deleted outside Fleet')).toBeVisible();
    await expect(photos.getByRole('definition')).toContainText(['192.0.2.20', content]);
  };
  await changeOutside('203.0.113.9');
  await expectToFit(page);
  await takeScreenshot(page, 'domain-outside');
  await photos.getByRole('button', { name: "Restore Fleet's version" }).click();
  await finishJob(page, fleet);
  expect(record.content).toBe('192.0.2.20');
  await expect(photos).not.toContainText('was changed outside Fleet');

  await changeOutside('192.0.2.30');
  await photos.getByRole('button', { name: "Keep Porkbun's version" }).click();
  await expect(photos).not.toContainText('was changed outside Fleet');
  await expect(photos.getByRole('link', { name: 'silver' })).toBeVisible();
  expect(porkbun.changes).toEqual(['dns/edit']);
});

const choose = async (page: Page, label: string, option: string) => {
  // The name of a required field begins with an asterisk.
  await page.getByRole('combobox', { name: new RegExp(`^(\\* ?)?${label}$`) }).click();
  await page.locator('.ant-select-item-option', { hasText: option }).locator('visible=true').click();
};
/**
 * Looks at the state of the job beside its end. A step can say Done a moment before.
 */
const expectJobDone = (page: Page) => expect(page.getByText(/^Ended /).locator('..')).toContainText('Done', jobTime);
/** From the page of a job that was just queued back to the domain, after the worker did it. */
async function finishJob(page: Page, fleet: RunningFleet) {
  await expect(page).toHaveURL(/\/jobs\//);
  await runJob(fleet);
  await expectJobDone(page);
  await expectReadableText(page);
  await page.getByRole('link', { name: 'example.com', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Names' })).toBeVisible();
}
const atPorkbun = () => porkbun.records.map(({ type, name, content }) => `${type} ${name} ${content}`).toSorted();

test('points a name at a machine, moves it to another one and points it back', async ({ page, startOwnFleet }) => {
  addRecord('A', 'old.example.com', '192.0.2.30');
  const fleet = await startWithDomains(startOwnFleet);
  await openManaged(page, fleet);
  await page.getByRole('link', { name: 'Point a name at a machine' }).click();
  await page.getByLabel('Name', { exact: true }).fill('photos');
  await choose(page, 'Machine that runs the service', 'copper');
  await choose(page, 'IPv4 address of copper', 'Client site');
  await expectToFit(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'point-name');
  await button(page, 'Check the service').click();
  await expect(page.getByText('Fleet is requesting the service from the machine')).toBeVisible();
  await expect(button(page, 'Save without the check')).toBeVisible();
  // Such as for the Fleet host.
  found = {
    lines: [
      { state: 'passed', text: 'copper is healthy. Online, says Pulse', isAboutMachine: true },
      { state: 'unchecked', text: '192.0.2.21: not checked' },
    ],
    answers: { ipv4: null, ipv6: null },
  };
  await runJob(fleet);
  await expect(page.getByText('192.0.2.21: not checked')).toBeVisible(jobTime);
  await expect(button(page, 'Save without the check')).toBeVisible();
  await button(page, 'Back').click();
  await button(page, 'Check the service').click();
  await expect(page.getByText('Fleet is requesting the service from the machine')).toBeVisible();
  found = {
    lines: [
      { state: 'passed', text: 'Port 443 of 192.0.2.21 is open' },
      { state: 'unchecked', text: 'It is unknown whether copper is healthy. Not monitored yet', isAboutMachine: true },
    ],
    answers: { ipv4: true, ipv6: true },
  };
  await runJob(fleet);
  await expect(page.getByText('Port 443 of 192.0.2.21 is open')).toBeVisible(jobTime);
  await expect(page.getByRole('radio', { name: 'IPv4 and IPv6' })).toBeChecked();
  const changes = page.getByRole('region', { name: 'DNS changes' });
  await expect(changes).toContainText('DNS changes for photos.example.com');
  await expect(changes).toContainText('2001:db8::20');
  await button(page, 'Save').click();
  await finishJob(page, fleet);
  expect(atPorkbun()).toEqual([
    'A old.example.com 192.0.2.30',
    'A photos.example.com 192.0.2.21',
    'AAAA photos.example.com 2001:db8::20',
  ]);

  const photos = entry(page, 'photos.example.com');
  await photos.getByRole('link', { name: 'Edit' }).click();
  await choose(page, 'Machine that runs the service', 'silver');
  await button(page, 'Check the service').click();
  await expect(page.getByText('Fleet is requesting the service from the machine')).toBeVisible();
  found = {
    lines: [
      { state: 'warning', text: 'silver is down. Offline, say Pulse and Tailscale', isAboutMachine: true },
      { state: 'unchecked', text: '192.0.2.30: not checked' },
    ],
    answers: { ipv4: null, ipv6: null },
  };
  await runJob(fleet);
  await expect(page.getByText('silver is down. Offline')).toBeVisible(jobTime);
  await expect(page.getByText('silver has no IPv6 address, so the AAAA record is removed')).toBeVisible();
  await expectToFit(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'point-review');
  const note = page.getByRole('alert').filter({ hasText: 'This moves visitors, not data' });
  await expect(note).toContainText('Stop anything that writes data on copper before the switch');
  await expect(note.getByRole('button', { name: 'How to move a service' })).toBeVisible();
  waitForDns = () => Promise.resolve(lookAgainIn(longWait, '9.9.9.9 still returns 192.0.2.21 for A'));
  await button(page, 'Move anyway').click();
  await expect(page).toHaveURL(/\/jobs\//);
  await runJob(fleet);
  await expect(page.getByText('9.9.9.9 still returns 192.0.2.21 for A')).toBeVisible(jobTime);
  await expect(button(page, 'Cancel the job')).toBeVisible();
  await expect(note.getByRole('button', { name: 'Point back' })).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'moving-job');
  await page.getByRole('link', { name: 'example.com', exact: true }).click();
  expect(atPorkbun()).toEqual(['A old.example.com 192.0.2.30', 'A photos.example.com 192.0.2.30']);

  await openTab(page, 'History');
  const history = page.getByRole('list', { name: 'History' }).locator('> li');
  await expect(history.first()).toContainText('Point photos.example.com at silver');
  await expectToFit(page);
  await takeScreenshot(page, 'domain-history');
  await page.getByRole('searchbox', { name: 'Search changes' }).fill('at copper');
  await expect(history).toHaveCount(1);
  await openTab(page, 'Names');
  await takeScreenshot(page, 'domain-names');
  waitForDns = done;
  await photos.getByRole('button', { name: 'Point back' }).click();
  await expect(page.getByRole('tooltip')).toContainText('is not copied back');
  await page.getByRole('tooltip').getByRole('button', { name: 'Point back' }).click();
  await finishJob(page, fleet);
  await expect(photos).toContainText('192.0.2.21');
  await expect(photos.getByRole('button', { name: 'Point back' })).toHaveCount(0);
  expect(atPorkbun()).toHaveLength(3);
});

test('fills the form with what a job has just changed, after going back to it', async ({ page, startOwnFleet }) => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  const fleet = await startWithDomains(startOwnFleet);
  await openManaged(page, fleet);
  const photos = entry(page, 'photos.example.com');
  await photos.getByRole('button', { name: 'Manage in Fleet' }).click();
  await page.getByRole('button', { name: 'Manage', exact: true }).click();
  await photos.getByRole('link', { name: 'Edit' }).click();
  await choose(page, 'Machine that runs the service', 'silver');
  await button(page, 'Check the service').click();
  await expect(page.getByText('Fleet is requesting the service from the machine')).toBeVisible();
  found = { lines: [{ state: 'passed', text: 'Port 443 is open' }], answers: { ipv4: true, ipv6: null } };
  await runJob(fleet);
  await expect(page.getByText('Port 443 is open')).toBeVisible(jobTime);
  await button(page, 'Move').click();
  await expect(page).toHaveURL(/\/jobs\//);
  await runJob(fleet);
  await expectJobDone(page);
  await page.goBack();
  await expect(page.getByText('Where should it be reachable?')).toBeVisible();
  // It must not have been filled from the old records, because nothing fills it again.
  const runsOn = page.locator('.ant-form-item').filter({ hasText: 'Machine that runs the service' });
  await expect(runsOn.getByTitle('silver')).toBeVisible();
});

/** Starts to move photos.example.com from copper to silver, and stays on the page of the job. */
async function startMove(page: Page, fleet: RunningFleet) {
  await openManaged(page, fleet);
  const photos = entry(page, 'photos.example.com');
  await photos.getByRole('button', { name: 'Manage in Fleet' }).click();
  await page.getByRole('button', { name: 'Manage', exact: true }).click();
  await photos.getByRole('link', { name: 'Edit' }).click();
  await choose(page, 'Machine that runs the service', 'silver');
  await button(page, 'Check the service').click();
  await expect(page.getByText('Fleet is requesting the service from the machine')).toBeVisible();
  found = { lines: [{ state: 'passed', text: 'Port 443 is open' }], answers: { ipv4: true, ipv6: null } };
  await runJob(fleet);
  await expect(page.getByText('Port 443 is open')).toBeVisible(jobTime);
  await button(page, 'Move').click();
  await expect(page).toHaveURL(/\/jobs\//);
  return photos;
}
const runsOn = (page: Page) => page.locator('.ant-form-item').filter({ hasText: 'Machine that runs the service' });

test('fills the form and the list with what a job changed that still waits for DNS', async ({
  page,
  startOwnFleet,
}) => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  const fleet = await startWithDomains(startOwnFleet);
  const photos = await startMove(page, fleet);
  waitForDns = () => Promise.resolve(lookAgainIn(longWait, 'Not yet'));
  // What the browser read a moment ago counts as new, so only the end of the step can make it read again.
  await page.clock.setFixedTime(new Date());
  await runJob(fleet);
  // At once, before the page can have asked for the job again.
  await page.goBack();
  await expect(runsOn(page).getByTitle('silver')).toBeVisible();
  await page.getByRole('link', { name: 'Back to Domains' }).click();
  await expect(photos.getByRole('link', { name: 'silver' })).toBeVisible();
});

test('notices the end of a job on another page, and refuses a form from before it', async ({ page, startOwnFleet }) => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  const fleet = await startWithDomains(startOwnFleet);
  const photos = await startMove(page, fleet);
  await page.getByRole('link', { name: 'example.com', exact: true }).click();
  await expect(photos.getByRole('link', { name: 'copper' })).toBeVisible();
  await page.clock.setFixedTime(new Date());
  await runJob(fleet);
  await expect(photos.getByRole('link', { name: 'silver' })).toBeVisible();

  await photos.getByRole('button', { name: 'Point back' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Point back' }).click();
  await expect(page).toHaveURL(/\/jobs\//);
  await page.getByRole('link', { name: 'example.com', exact: true }).click();
  await photos.getByRole('link', { name: 'Edit' }).click();
  await expect(runsOn(page).getByTitle('silver')).toBeVisible();
  const listWasRead = page.waitForResponse(async (answer) => (await answer.text()).includes('photos'));
  await runJob(fleet);
  await listWasRead;
  // The form still says what it was filled with.
  await expect(runsOn(page).getByTitle('silver')).toBeVisible();
  await button(page, 'Check the service').click();
  await expect(page.getByText('This record has changed since you loaded the page')).toBeVisible();
  expect(atPorkbun()).toEqual(['A photos.example.com 192.0.2.20']);
});

/** Changes the records behind the back of the page, and ends a job, so that the page reads them again. */
function changeRecordsElsewhere(fleet: RunningFleet, change: (database: Database) => void) {
  const database = openDatabase(databaseFileIn(fleet.dataDirectory));
  change(database);
  database.insert(jobTable).values({ type: 'read_domains', status: 'succeeded', finishedAt: new Date() }).run();
  database.$client.close();
}

test('fills a form that is opened after a refusal from the records of now', async ({ page, startOwnFleet }) => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  const fleet = await startWithDomains(startOwnFleet);
  await openManaged(page, fleet);
  const photos = entry(page, 'photos.example.com');
  await photos.getByRole('button', { name: 'Manage in Fleet' }).click();
  await page.getByRole('button', { name: 'Manage', exact: true }).click();
  await photos.getByRole('link', { name: 'Edit' }).click();
  await expect(runsOn(page).getByTitle('copper')).toBeVisible();
  // No job did this, so nothing tells the page.
  const database = openDatabase(databaseFileIn(fleet.dataDirectory));
  database.update(dnsRecord).set({ ttl: 900 }).where(eq(dnsRecord.type, 'A')).run();
  database.$client.close();
  await page.route(/_serverFn/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    await route.continue().catch(() => undefined);
  });
  await button(page, 'Check the service').click();
  await expect(page.getByText('This record has changed since you loaded the page')).toBeVisible();
  await page.getByRole('link', { name: 'Back to Domains' }).click();
  await photos.getByRole('link', { name: 'Edit' }).click();
  await button(page, 'Check the service').click();
  await expect(page.getByText('Fleet is requesting the service from the machine')).toBeVisible();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('keeps what was entered when the record is deleted meanwhile, and says so', async ({ page, startOwnFleet }) => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  addRecord('TXT', 'example.com', 'first');
  const fleet = await startWithDomains(startOwnFleet);
  await openManaged(page, fleet);
  const photos = entry(page, 'photos.example.com');
  await photos.getByRole('button', { name: 'Manage in Fleet' }).click();
  await page.getByRole('button', { name: 'Manage', exact: true }).click();
  await expect(photos).not.toContainText('Not managed');
  await openTab(page, 'Other records');
  await others(page).getByRole('button', { name: 'Manage in Fleet' }).click();
  await page.getByRole('button', { name: 'Manage', exact: true }).click();
  await others(page).getByRole('button', { name: 'Edit' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit the TXT record of example.com' });
  await dialog.getByRole('textbox', { name: 'Value' }).fill('a long text');
  changeRecordsElsewhere(fleet, (database) => database.delete(dnsRecord).where(eq(dnsRecord.type, 'TXT')).run());
  await expect(dialog).toContainText('This record has been deleted in the meantime', jobTime);
  await expect(dialog.getByRole('textbox', { name: 'Value' })).toHaveValue('a long text');
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
  await expectToFit(page);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();

  await openTab(page, 'Names');
  await photos.getByRole('link', { name: 'Edit' }).click();
  await choose(page, 'Machine that runs the service', 'silver');
  changeRecordsElsewhere(fleet, (database) => database.delete(dnsRecord).where(eq(dnsRecord.type, 'A')).run());
  await expect(page.getByText('This name has been deleted in the meantime')).toBeVisible(jobTime);
  await expect(runsOn(page).getByTitle('silver')).toBeVisible();
  await button(page, 'Check the service').click();
  await expect(page.getByText('This record has changed since you loaded the page')).toBeVisible();
  await expectToFit(page);
});

test('offers a second name for Tailscale only, and says what that means', async ({ page, startOwnFleet }) => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  const fleet = await startWithDomains(startOwnFleet);
  await openManaged(page, fleet);
  const photos = entry(page, 'photos.example.com');
  await photos.getByRole('button', { name: 'Manage in Fleet' }).click();
  await page.getByRole('button', { name: 'Manage', exact: true }).click();
  await photos.getByRole('button', { name: 'More for photos.example.com' }).click();
  await expect(page.getByRole('menuitem', { name: 'Delete' })).toBeVisible();
  await takeScreenshot(page, 'domain-more');
  await page.getByRole('menuitem', { name: 'Add a name for Tailscale only' }).click();
  await expect(page.getByTitle('example.com', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('photos-ts');
  await expect(page.getByRole('radio', { name: 'Tailscale only' })).toBeChecked();
  await expect(page.getByText('DNS alone does not make a service private')).toBeVisible();
  await expect(page.getByText('Primary, currently 100.64.0.20')).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'point-tailscale');
  const publicNote = page.getByText('This machine also accepts visitors on its public address');
  await expect(publicNote).toBeVisible();
  // Its role is for visitors too, but it has no public address.
  await choose(page, 'Machine that runs the service', 'attic');
  await expect(page.getByText('Primary, currently 100.64.0.50')).toBeVisible();
  await expect(publicNote).toHaveCount(0);
  await choose(page, 'Machine that runs the service', 'silver');
  await expect(page.getByText('silver has no Tailscale address')).toBeVisible();
  await button(page, 'Check the service').click();
  await expect(page.getByText('Choose the machine that visitors reach', { exact: true })).toBeVisible();
});

test('adds, changes and deletes another record, and asks once more for email', async ({ page, startOwnFleet }) => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  const fleet = await startWithDomains(startOwnFleet);
  await openManaged(page, fleet);
  await openTab(page, 'Other records');
  await button(page, 'Add a record').click();
  const dialog = page.getByRole('dialog', { name: 'Add a record' });
  await expect(dialog.getByTitle('example.com', { exact: true })).toBeVisible();
  await choose(page, 'Type', 'MX');
  await expect(dialog).toContainText('The server that receives email');
  await dialog.getByRole('textbox', { name: 'Value' }).fill('not a server');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toContainText('This is no value for a record of type MX');
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'other-record');
  await dialog.getByRole('textbox', { name: 'Value' }).fill('mail.example.net');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('dialog', { name: /email/ }).getByRole('button', { name: 'Change it' }).click();
  await finishJob(page, fleet);
  expect(porkbun.records.at(-1)).toMatchObject({ type: 'MX', name: 'example.com', prio: '10' });

  await openTab(page, 'Other records');
  await others(page).getByRole('button', { name: 'Edit' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit the MX record of example.com' });
  await edit.getByLabel('Priority').fill('20');
  await edit.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('dialog', { name: /email/ }).getByRole('button', { name: 'Change it' }).click();
  await finishJob(page, fleet);
  expect(porkbun.records.at(-1)).toMatchObject({ content: 'mail.example.net', prio: '20' });

  await openTab(page, 'Other records');
  await others(page).getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('dialog', { name: 'Delete MX of example.com?' }).getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('dialog', { name: /email/ }).getByRole('button', { name: 'Change it' }).click();
  await finishJob(page, fleet);
  expect(porkbun.records).toHaveLength(1);
});

test('deletes an extra address of a name, which can move again then', async ({ page, startOwnFleet }) => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  const fleet = await startWithDomains(startOwnFleet);
  await openManaged(page, fleet);
  const photos = entry(page, 'photos.example.com');
  await photos.getByRole('button', { name: 'Manage in Fleet' }).click();
  await page.getByRole('button', { name: 'Manage', exact: true }).click();
  await expect(photos).not.toContainText('Not managed');
  addRecord('A', 'photos.example.com', '203.0.113.9');
  await button(page, 'Read now').click();
  await expect(page.getByText('Fleet is reading the domains')).toBeVisible();
  await runJob(fleet);
  await expect(photos).toHaveCount(2, jobTime);
  const extra = photos.filter({ hasText: '203.0.113.9' });
  await expect(extra).toContainText('Delete the ones that should not be there');
  await expect(extra.getByRole('button', { name: 'Manage in Fleet' })).toHaveCount(0);
  await expectToFit(page);
  await extra.getByRole('button', { name: 'Delete A 203.0.113.9' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete A of photos.example.com?' });
  await expect(dialog).toContainText('Its value is 203.0.113.9');
  await expect(dialog).toContainText('can restore it on the History tab only if the name has no other address');
  // The browser takes what it read in the last second for new. The page must ask again also when the job ends that fast.
  await page.clock.setFixedTime(new Date());
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await finishJob(page, fleet);
  expect(atPorkbun()).toEqual(['A photos.example.com 192.0.2.20']);
  await expect(photos).toHaveCount(1);
});

test('asks for the service and the protocol in the name of an SRV record, and shows a new TTL', async ({
  page,
  startOwnFleet,
}) => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  const fleet = await startWithDomains(startOwnFleet);
  await openManaged(page, fleet);
  await openTab(page, 'Other records');
  await button(page, 'Add a record').click();
  const dialog = page.getByRole('dialog', { name: 'Add a record' });
  await choose(page, 'Type', 'SRV');
  await dialog.getByRole('textbox', { name: 'Name' }).fill('sip');
  await dialog.getByRole('textbox', { name: 'Value' }).fill('5 70000 sip.example.net');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.locator('.ant-form-item-explain')).toContainText([
    'Start with the service',
    'This is not a valid value',
  ]);
  await dialog.getByRole('textbox', { name: 'Name' }).fill('_sip._tcp');
  await dialog.getByRole('textbox', { name: 'Value' }).fill('5 5060 sip.example.net');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await finishJob(page, fleet);
  expect(porkbun.records.at(-1)).toMatchObject({ type: 'SRV', name: '_sip._tcp.example.com' });

  await openTab(page, 'Other records');
  await others(page).getByRole('button', { name: 'Edit' }).click();
  const edit = page.getByRole('dialog', { name: /^Edit the SRV record/ });
  await edit.getByLabel('TTL (time to live), in seconds').fill('3600');
  await edit.getByRole('button', { name: 'Save' }).click();
  await finishJob(page, fleet);
  await openTab(page, 'History');
  await expect(page.getByRole('list', { name: 'History' }).locator('> li').first()).toContainText(
    '10 5 5060 sip.example.net (TTL 600) → 10 5 5060 sip.example.net (TTL 3600)',
  );
  await expectToFit(page);
});

test('lets an SRV record from Porkbun without a service in its name be edited into a valid one', async ({
  page,
  startOwnFleet,
}) => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  const record = addRecord('SRV', 'sip.example.com', '5 5060 sip.example.net', '10');
  const fleet = await startWithDomains(startOwnFleet);
  await openManaged(page, fleet);
  await openTab(page, 'Other records');
  await others(page).getByRole('button', { name: 'Manage in Fleet' }).click();
  await page.getByRole('button', { name: 'Manage', exact: true }).click();
  await others(page).getByRole('button', { name: 'Edit' }).click();
  const dialog = page.getByRole('dialog', { name: /^Edit the SRV record/ });
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.locator('.ant-form-item-explain')).toContainText('Start with the service');
  await dialog.getByRole('textbox', { name: 'Name' }).fill('_sip._tcp');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await finishJob(page, fleet);
  expect(record.name).toBe('_sip._tcp.example.com');
});

test('offers to update every record after an address changed', async ({ page, startOwnFleet }) => {
  addRecord('A', 'photos.example.com', '192.0.2.30');
  const fleet = await startWithDomains(startOwnFleet);
  await openManaged(page, fleet);
  const photos = entry(page, 'photos.example.com');
  await photos.getByRole('button', { name: 'Manage in Fleet' }).click();
  await page.getByRole('button', { name: 'Manage', exact: true }).click();
  await expect(photos).not.toContainText('Not managed');
  const database = openDatabase(databaseFileIn(fleet.dataDirectory));
  database.update(machineAddress).set({ address: '192.0.2.31' }).where(eq(machineAddress.address, '192.0.2.30')).run();
  database.$client.close();
  await photos.getByRole('link', { name: 'silver' }).click();
  // The page before showed the same list, and is not asked again within a second.
  await page.reload();
  await expect(page.getByText("1 record in DNS still has a machine's previous address")).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'outdated-records');
  const outdated = page.getByText("1 record in DNS still has a machine's previous address");
  await openPage(page, `${fleet.address}/domains?domains=example.dev`);
  await expect(page.getByText('No names point at an address yet')).toBeVisible();
  await expect(outdated).toHaveCount(0);
  await openPage(page, `${fleet.address}/domains?domains=example.com`);
  await expect(outdated).toBeVisible();
  await button(page, 'Update 1 record').click();
  await finishJob(page, fleet);
  expect(atPorkbun()).toEqual(['A photos.example.com 192.0.2.31']);
});

test('names Read now as before when the animation of its icon never ends', async ({ page, startOwnFleet }) => {
  const fleet = await startWithDomains(startOwnFleet);
  await openPage(page, `${fleet.address}/domains?tab=domains`);
  // The browser may report no end either when a reading is over before the animation began, as on a slow computer.
  await page.addStyleTag({ content: '.ant-btn-loading-icon { transition: none !important; }' });
  await button(page, 'Read now').click();
  await expect(page.getByRole('button', { name: 'loading Read now' })).toBeVisible();
  await runJob(fleet);
  await expect(page.getByRole('link', { name: 'example.com', exact: true })).toBeVisible(jobTime);
  await expect(button(page, 'Read now')).toBeVisible();
});
