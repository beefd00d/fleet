import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { saveResults } from '../../src/server/checks/saveResults';
import { readSubject } from '../../src/server/checks/subject';
import { openDatabase } from '../../src/server/database/connection';
import { job, machine } from '../../src/server/database/schema';
import { homePortsKey, networkKey, saveHomeSnapshot } from '../../src/server/home/homeSnapshots';
import { databaseFileIn, parseWorkerSettings } from '../../src/server/settings';
import { homePortsCheckKey } from '../../src/shared';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  pick,
  takeScreenshot,
  test,
} from './helpers';
import { addManyMachines } from './manyMachines';

async function openMachine(page: Page, name: string) {
  await page.getByRole('link', { name, exact: true }).locator('visible=true').click();
  await expect(page.locator('.ant-page-header-heading')).toContainText(name);
}

const pencil = (page: Page, label: string) => page.getByRole('button', { name: `Edit ${label}`, exact: true });
const editorOf = (page: Page, label: string) => page.getByRole('form', { name: `Edit ${label}`, exact: true });
/** The label with its value, as the page shows them. */
const detail = (page: Page, label: string) =>
  page.locator('.ant-descriptions-item-container').filter({ has: page.getByText(label, { exact: true }) });
const questionOn = (page: Page) => page.getByRole('dialog', { name: 'Save this change?' });

async function edit(page: Page, label: string) {
  await pencil(page, label).click();
  return editorOf(page, label);
}

test('shows what a device answers, and the open ports of a home without its address', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet({
    installer: true,
    prepare: (database) => {
      addManyMachines(database);
      const now = new Date();
      const idOf = (name: string) => database.select().from(machine).where(eq(machine.name, name)).get()?.id ?? '';
      const [gatewayId, deviceId] = [idOf('machine-01'), idOf('machine-02')];
      const home = { kind: 'dedicated', hosting: 'home' } as const;
      database
        .update(machine)
        .set({ ...home, isHomeGateway: true, lifecycle: 'active', manageLevel: 'manage' })
        .where(eq(machine.id, gatewayId))
        .run();
      database.update(machine).set({ hosting: 'home', kind: 'network_device' }).where(eq(machine.id, deviceId)).run();
      const openPorts = [{ port: 8080, firstSeenAt: now.toISOString(), isFromFirstLook: true }];
      const ports = { openPorts, askedPorts: 118, checkedAt: now.toISOString(), problem: null };
      saveHomeSnapshot(database, gatewayId, { integration: homePortsKey, payload: ports }, now);
      const gateway = database.select().from(machine).where(eq(machine.id, gatewayId)).get();
      if (!gateway) throw new Error('No gateway');
      const found = {
        machine: gateway,
        audit: { problem: 'Only the home was looked at' },
        outside: { answers: [], problems: [], notChecked: [] },
        homeLook: { openPorts, problem: null, notChecked: null },
        now,
      };
      const settings = parseWorkerSettings({ NODE_ENV: 'test', FLEET_DATA_DIRECTORY: '/nowhere' });
      database.transaction((transaction) =>
        saveResults(transaction, readSubject(transaction, settings, found), { keys: [homePortsCheckKey] }),
      );
      const answer = {
        address: '192.168.1.1',
        locationId: null,
        isUp: true,
        responseMs: 3.4,
        pagePort: 443,
        problem: null,
      } as const;
      const seen = { ...answer, lastUpAt: now.toISOString() };
      saveHomeSnapshot(database, deviceId, { integration: networkKey, payload: seen }, now);
    },
  });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  await expect(page.getByRole('region', { name: 'Open ports at home' })).toContainText('Port 8080, first seen');
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'home-ports');
  await page.getByRole('region', { name: 'Open ports at home' }).getByRole('link', { name: 'Checks' }).click();
  await expect(page.getByRole('tab', { name: 'Checks' })).toHaveAttribute('aria-selected', 'true');
  const finding = page.getByRole('listitem').filter({ hasText: 'No unexpected port answers at the home' });
  await expect(finding).toContainText('Port 8080 answers at the public address of the home');
  await expect(finding.getByRole('button', { name: 'This is expected' })).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'home-ports-finding');
  await openPage(page, address);
  await openMachine(page, 'machine-02');
  await expect(page.getByRole('region', { name: 'Network check' })).toContainText('Online. It answers in 3 ms');
  await expect(page.getByRole('region', { name: 'Network check' })).toContainText('Its https page answers');
  await takeScreenshot(page, 'network-check');
});

test('edits a text where it is shown', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  await expect(page.getByText('Not monitored yet')).toBeVisible();
  await expect(page.getByText('ssh alex@machine-01')).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'machine-overview');

  const editor = await edit(page, 'Purpose');
  await expect(editor.getByLabel('Purpose')).toBeFocused();
  await expect(editor.getByLabel('Purpose')).toHaveValue('Number 1');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Photo library');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'machine-edit');
  await page.keyboard.press('Enter');
  await expect(editor).toBeHidden();
  await expect(detail(page, 'Purpose')).toContainText('Photo library');
  await expect(pencil(page, 'Purpose')).toBeFocused();

  // Escape keeps what was there, also from the keyboard alone.
  await page.keyboard.press('Enter');
  await expect(editor.getByLabel('Purpose')).toBeFocused();
  await page.keyboard.type('Not this');
  await page.keyboard.press('Escape');
  await expect(editor).toBeHidden();
  await expect(detail(page, 'Purpose')).toContainText('Photo library');
  await expect(detail(page, 'Purpose')).not.toContainText('Not this');

  await edit(page, "Label in the provider's dashboard");
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await page.getByRole('button', { name: 'Cancel' }).click();

  const consoleEditor = await edit(page, 'Emergency console');
  const consoleInput = consoleEditor.getByLabel('Emergency console');
  await consoleInput.fill('javascript:alert(1)');
  await consoleEditor.getByRole('button', { name: 'Save' }).click();
  await expect(consoleEditor.getByRole('alert')).toHaveText('Use an address that starts with https://');
  await expect(consoleInput).toHaveAttribute('aria-invalid', 'true');
  await takeScreenshot(page, 'machine-edit-refused');
  await consoleInput.fill('https://console.example.dev');
  await expect(consoleEditor.getByRole('alert')).toHaveCount(0);
  await consoleEditor.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('link', { name: 'Open the console' })).toHaveAttribute(
    'href',
    'https://console.example.dev',
  );

  // Enter starts a new line in a long text.
  const notes = await edit(page, 'Notes');
  await page.keyboard.type('First line');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Second line');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(notes).toBeHidden();
  await expect(page.getByRole('region', { name: 'Notes' }).getByRole('paragraph')).toHaveText([
    'First line',
    'Second line',
  ]);

  await page.getByRole('tab', { name: 'Events' }).click();
  await expect(page.getByText('Purpose: Number 1 → Photo library')).toBeVisible();
  await expect(page.getByText('owner@example.dev').first()).toBeVisible();
  await takeScreenshot(page, 'machine-events');
});

test('stays as it is when a job ended elsewhere and the answers are slow', async ({ page, startOwnFleet }) => {
  const { address, dataDirectory } = await startOwnFleet({ prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  // The page asks every 10 seconds while it knows of no job.
  const endWasNoticed = page.waitForResponse(
    async (answer) => answer.url().includes('_serverFn') && (await answer.text()).includes('Number 1'),
    { timeout: 15_000 },
  );
  const database = openDatabase(databaseFileIn(dataDirectory));
  database.insert(job).values({ type: 'read_domains', status: 'succeeded', finishedAt: new Date() }).run();
  database.$client.close();
  await endWasNoticed;
  await page.route(/_serverFn/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await route.continue().catch(() => undefined);
  });
  await pencil(page, 'Purpose').click();
  await expect(editorOf(page, 'Purpose').getByLabel('Purpose')).toBeFocused({ timeout: 1500 });
  await expect(page.locator('.ant-page-header-heading')).toContainText('machine-01', { timeout: 100 });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('edits a choice, a switch and lists', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');

  const kind = await edit(page, 'Kind');
  // The first Escape closes the list, the second one the field.
  await page.keyboard.press('Escape');
  await expect(kind.getByRole('combobox')).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Escape');
  await expect(kind).toBeHidden();
  await edit(page, 'Kind');
  // Without SFTP storage, which the server refuses for a machine with another main role.
  await expect(page.locator('.ant-select-item-option .ant-select-item-option-content')).toHaveText([
    'VPS',
    /^Dedicated server/,
    /^Network device/,
  ]);
  await takeScreenshot(page, 'machine-edit-kind');
  await pick(page, 'Dedicated server');
  await expect(kind.getByRole('combobox')).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Enter');
  await expect(kind).toBeHidden();
  await expect(detail(page, 'Kind')).toContainText('Dedicated server');

  const alwaysOn = await edit(page, 'Always on');
  await page.keyboard.press('Space');
  await expect(alwaysOn.getByRole('switch')).not.toBeChecked();
  await page.keyboard.press('Enter');
  await expect(alwaysOn).toBeHidden();
  await expect(detail(page, 'Always on')).toContainText('No');

  const tags = await edit(page, 'Tags');
  await page.keyboard.type('photos');
  await page.keyboard.press('Enter');
  await page.keyboard.type('family');
  // What was typed counts, also without Enter.
  await tags.getByRole('button', { name: 'Save' }).click();
  await expect(tags).toBeHidden();
  await expect(detail(page, 'Tags').locator('.ant-tag')).toHaveText(['family', 'photos']);
  // Enter adds what was typed, also with the list closed. The next one saves.
  await edit(page, 'Tags');
  await page.keyboard.type('archive');
  await expect(tags.getByRole('combobox')).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Enter');
  await expect(tags.getByRole('combobox')).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.type('old');
  await page.keyboard.press('Escape');
  await expect(tags.getByRole('combobox')).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Enter');
  await expect(tags.getByTitle('old', { exact: true })).toBeVisible();
  await expect(tags.getByRole('combobox')).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Enter');
  await expect(tags).toBeHidden();
  await expect(detail(page, 'Tags').locator('.ant-tag')).toHaveText(['archive', 'family', 'old', 'photos']);
  await edit(page, 'Tags');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await tags.getByRole('button', { name: 'Save' }).click();
  await expect(tags).toBeHidden();
  await expect(detail(page, 'Tags')).toContainText('-');

  const roles = await edit(page, 'Additional roles');
  for (const system of ['Proxmox', 'TrueNAS']) {
    await page.keyboard.type(system);
    await expect(page.locator('.ant-select-item-option')).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+a');
  }
  await page.keyboard.type('Storage');
  await page.keyboard.press('Enter');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await roles.getByRole('button', { name: 'Save' }).click();
  await expect(roles).toBeHidden();
  await expect(detail(page, 'Additional roles')).toContainText('Storage');

  const provider = await edit(page, 'Provider');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Hosting');
  await page.keyboard.press('Enter');
  await expect(provider).toBeHidden();
  await expect(detail(page, 'Provider')).toContainText('Hosting');
  await expect(detail(page, 'Provider')).not.toContainText('Example');
  // A suggestion that starts with what was typed is highlighted. The first Enter takes it, and the second one saves.
  await edit(page, 'Provider');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Exa');
  await expect(page.locator('.ant-select-item-option-active')).toHaveText('Example Hosting');
  await page.keyboard.press('Enter');
  await expect(provider.getByLabel('Provider')).toHaveValue('Example Hosting');
  await expect(provider.getByLabel('Provider')).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Enter');
  await expect(provider).toBeHidden();
  await expect(detail(page, 'Provider')).toContainText('Example Hosting');
});

test('confirms a change of the costs, and one that changes a second field', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  await page.getByRole('tab', { name: 'Costs and traffic' }).click();

  const price = await edit(page, 'Price per term');
  await price.getByLabel('Price per term').fill('$1,200');
  await page.keyboard.press('Enter');
  await expect(price).toBeHidden();
  await expect(detail(page, 'Per month')).toContainText('$100.00');

  const renewal = await edit(page, 'Renewal date');
  await renewal.getByLabel('Renewal date').fill('2027-03-01');
  await page.keyboard.press('Enter');
  await expect(detail(page, 'Renewal date')).toContainText('2027-03-01');

  const resetDay = await edit(page, 'Traffic starts again on day');
  await resetDay.getByLabel('Traffic starts again on day').fill('40');
  await page.keyboard.press('Enter');
  await expect(resetDay.getByRole('alert')).toHaveText('Enter a day from 1 to 31');
  await resetDay.getByLabel('Traffic starts again on day').fill('5th');
  await page.keyboard.press('Enter');
  await expect(resetDay.getByRole('alert')).toHaveText('Enter a day from 1 to 31');
  await expect(resetDay.getByLabel('Traffic starts again on day')).toHaveValue('5th');
  await page.keyboard.press('Escape');

  const allowance = await edit(page, 'Traffic allowance');
  await allowance.getByLabel('Traffic allowance').fill('20');
  await page.keyboard.press('Enter');
  await expect(allowance).toBeHidden();
  await expect(detail(page, 'Traffic allowance')).toContainText('20 TB a month');
  const unmetered = await edit(page, 'Unmetered traffic');
  await page.keyboard.press('Space');
  await page.keyboard.press('Enter');
  await expect(questionOn(page).getByRole('definition')).toHaveText(['no → yes', '20 TB a month → empty']);
  await takeScreenshot(page, 'machine-confirm');
  await questionOn(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(questionOn(page)).toBeHidden();
  await expect(unmetered).toBeVisible();
  await unmetered.getByRole('button', { name: 'Save' }).click();
  await questionOn(page).getByRole('button', { name: 'Save' }).click();
  await expect(unmetered).toBeHidden();
  await expect(detail(page, 'Traffic allowance')).toContainText('No limit');
  await expect(pencil(page, 'Traffic allowance')).toHaveCount(0);
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'machine-costs');
});

test('hides what only a rented machine has, for one at home', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    prepare: (database) => {
      addManyMachines(database);
      database
        .update(machine)
        .set({ hosting: 'home', providerId: null, priceCents: null, termMonths: null })
        .where(eq(machine.name, 'machine-01'))
        .run();
    },
  });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  const showButton = page.getByRole('button', { name: 'Show the fields for a rented machine' }).locator('visible=true');
  await expect(detail(page, 'Purpose')).toBeVisible();
  for (const label of ['Provider', 'Emergency console']) await expect(detail(page, label)).toBeHidden();
  const purpose = await edit(page, 'Purpose');
  await purpose.getByLabel('Purpose').fill('Half a sen');
  await showButton.click();
  for (const label of ['Provider', 'Emergency console']) await expect(detail(page, label)).toBeVisible();
  await expect(purpose.getByLabel('Purpose')).toHaveValue('Half a sen');
  await expect(showButton).toBeHidden();

  await page.getByRole('tab', { name: 'Costs and traffic' }).click();
  const costs = ['Price per term', 'Term', 'Per month', 'Per year', 'Renewal date', 'Traffic allowance'];
  for (const label of costs) await expect(detail(page, label)).toBeHidden();
  await expect(detail(page, 'Port speed')).toBeVisible();
  await takeScreenshot(page, 'machine-home-costs');
  await showButton.click();
  for (const label of costs) await expect(detail(page, label)).toBeVisible();
  const price = await edit(page, 'Price per term');
  await price.getByLabel('Price per term').fill('10');
  await page.keyboard.press('Enter');
  await expect(price).toBeHidden();

  // What has a value is not hidden.
  await page.reload({ waitUntil: 'networkidle' });
  await expect(detail(page, 'Price per term')).toContainText('$10.00');
  await expect(detail(page, 'Renewal date')).toBeHidden();
});

test('empties fields', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  const purpose = await edit(page, 'Purpose');
  await purpose.getByLabel('Purpose').fill('');
  await page.keyboard.press('Enter');
  await expect(purpose).toBeHidden();
  await expect(detail(page, 'Purpose')).toContainText('-');
  await expect(pencil(page, 'Purpose')).toBeVisible();

  await page.getByRole('tab', { name: 'Costs and traffic' }).click();
  const term = await edit(page, 'Term');
  await term.getByLabel('Term').fill('');
  await page.keyboard.press('Enter');
  await expect(term).toBeHidden();
  await expect(detail(page, 'Term')).toContainText('Unknown');
});

test('keeps each open field on its own', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  const purpose = await edit(page, 'Purpose');
  await purpose.getByLabel('Purpose').fill('Photo library');
  const notes = await edit(page, 'Notes');
  await notes.getByLabel('Notes').fill('Half a sen');
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('This browser has no fixed size');
  // As when a phone is turned.
  await page.setViewportSize({ width: viewport.height, height: viewport.width });
  await expect(purpose.getByLabel('Purpose')).toHaveValue('Photo library');
  await page.setViewportSize(viewport);
  await expect(purpose.getByLabel('Purpose')).toHaveValue('Photo library');

  // The answer comes when the owner is already in the other field.
  let answer = () => {};
  const mayAnswer = new Promise<void>((resolve) => (answer = resolve));
  await page.route('**/_serverFn/**', async (route) => {
    if (route.request().method() === 'POST') await mayAnswer;
    await route.continue();
  });
  await purpose.getByRole('button', { name: 'Save' }).click();
  await notes.getByLabel('Notes').focus();
  await page.keyboard.press('End');
  answer();
  await expect(purpose).toBeHidden();
  await expect(notes.getByLabel('Notes')).toBeFocused();
  await page.keyboard.type('tence');
  await expect(notes.getByLabel('Notes')).toHaveValue('Half a sentence');
  // The change of the purpose was the owner's own, so it is no conflict.
  await notes.getByRole('button', { name: 'Save' }).click();
  await expect(notes).toBeHidden();
  await expect(page.getByRole('region', { name: 'Notes' })).toContainText('Half a sentence');
});

test('says only once that several quick changes are saved', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  const messages = page.locator('.ant-message').getByText('Saved');
  for (const label of ['Purpose', "Label in the provider's dashboard", 'Placement notes']) {
    const editor = await edit(page, label);
    await editor.getByRole('textbox', { name: label }).fill('Changed');
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect(editor).toBeHidden();
    await expect(messages).toHaveCount(1);
    // Most of the time that a message is shown, so the last one must have started its time again.
    await page.waitForTimeout(2000);
    await expect(messages).toHaveCount(1);
  }
});

test('notices a change from elsewhere', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  const other = await page.context().newPage();
  await openPage(other, page.url());
  const saveElsewhere = async (label: string, text: string) => {
    const form = await edit(other, label);
    await form.getByLabel(label).fill(text);
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(form).toBeHidden();
  };

  const purpose = await edit(page, 'Purpose');
  await purpose.getByLabel('Purpose').fill('Mine');
  await saveElsewhere('Purpose', 'Changed elsewhere');
  await purpose.getByRole('button', { name: 'Save' }).click();
  await expect(purpose.getByRole('alert')).toContainText('This machine was changed after you opened the page');
  await expect(purpose.getByRole('alert')).toContainText('Changed elsewhere');
  await expect(purpose.getByLabel('Purpose')).toHaveValue('Mine');
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'machine-conflict');
  await purpose.getByRole('button', { name: 'Save' }).click();
  await expect(purpose).toBeHidden();
  await expect(detail(page, 'Purpose')).toContainText('Mine');

  // Another field was changed, and this page does not know it yet.
  await other.reload({ waitUntil: 'networkidle' });
  const alwaysOn = await edit(other, 'Always on');
  await edit(page, 'Purpose');
  await purpose.getByLabel('Purpose').fill('Still mine');
  await alwaysOn.getByRole('switch').click();
  await alwaysOn.getByRole('button', { name: 'Save' }).click();
  await expect(alwaysOn).toBeHidden();
  await purpose.getByRole('button', { name: 'Save' }).click();
  await expect(purpose.getByRole('alert')).toContainText('The change was in another field');
  await purpose.getByRole('button', { name: 'Save' }).click();
  await expect(purpose).toBeHidden();

  // Another field that the refreshed page already shows is no conflict, and what was typed stays.
  await edit(page, 'Purpose');
  await purpose.getByLabel('Purpose').fill('Mine again');
  await other.reload({ waitUntil: 'networkidle' });
  await saveElsewhere('Placement notes', 'Keep free');
  await other.close();
  // What the browser does when the owner comes back to this tab. Data younger than a second is not loaded again.
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await expect(detail(page, 'Placement notes')).toContainText('Keep free', { timeout: 1000 });
  }).toPass();
  await expect(purpose.getByLabel('Purpose')).toHaveValue('Mine again');
  await purpose.getByRole('button', { name: 'Save' }).click();
  await expect(purpose).toBeHidden();
  await expect(detail(page, 'Purpose')).toContainText('Mine again');
});

test('offers a new identifier with a new role', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  await page.getByRole('button', { name: 'Change role or location' }).click();
  const form = page.getByRole('dialog', { name: 'Change role or location' });
  await expect(form.getByRole('button', { name: 'Review changes' })).toBeDisabled();
  await form.getByRole('radio', { name: /Storage and backups/ }).check();
  await expect(form.getByTestId('identifier')).toHaveText('sto01.nyc');
  await takeScreenshot(page, 'machine-assign');
  await form.getByRole('button', { name: 'Review changes' }).click();
  const question = page.getByRole('dialog', { name: 'Change machine-01?' });
  await expect(question.getByText('app01.nyc → sto01.nyc')).toBeVisible();
  await question.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.ant-page-header-heading')).toContainText('sto01.nyc');
});

test('makes a Proxmox node by its role', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  const form = page.getByRole('dialog', { name: 'Change role or location' });
  await expect(page.getByRole('tab', { name: 'Guests' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Change role or location' }).click();
  await form.getByRole('radio', { name: /Proxmox node/ }).check();
  await expect(form.getByTestId('identifier')).toHaveText('pve01.nyc');
  await form.getByRole('button', { name: 'Review changes' }).click();
  await page.getByRole('dialog', { name: 'Change machine-01?' }).getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.ant-page-header-heading')).toContainText('pve01.nyc');
  await expect(detail(page, 'Kind')).toContainText('VPS');
  await page.getByRole('tab', { name: 'Guests' }).click();
  await expect(page.getByText('Not read yet')).toBeVisible();
});

test('gives a kept identifier back with the old role', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  const form = page.getByRole('dialog', { name: 'Change role or location' });
  const question = page.getByRole('dialog', { name: 'Change machine-01?' });
  const chooseRole = async (newRole: RegExp) => {
    await page.getByRole('button', { name: 'Change role or location' }).click();
    await form.getByRole('radio', { name: newRole }).check();
    await expect(form.getByTestId('identifier')).toBeVisible();
  };
  const save = async () => {
    await form.getByRole('button', { name: 'Review changes' }).click();
    await question.getByRole('button', { name: 'Save' }).click();
    await expect(form).toBeHidden();
  };

  await chooseRole(/Storage and backups/);
  await form.getByRole('radio', { name: 'Keep app01.nyc' }).check();
  await save();
  await chooseRole(/Applications/);
  await expect(form.getByTestId('identifier')).toHaveText('app01.nyc');
  await save();
  await expect(page.locator('.ant-page-header-heading')).toContainText('app01.nyc');
});

test('keeps the addresses in order', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  await page.getByRole('tab', { name: 'Addresses' }).click();
  const add = async (text: string) => {
    await page.getByRole('button', { name: 'Add an address' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add an address' });
    await dialog.getByLabel('IP address').fill(text);
    await dialog.getByRole('button', { name: 'Add' }).click();
    return dialog;
  };
  const item = (text: string) =>
    page.getByRole('region', { name: 'Public addresses' }).getByRole('listitem').filter({ hasText: text });

  await expect(await add('2001:DB8:0::20')).toBeHidden();
  await expect(item('2001:db8::20').getByText('Primary', { exact: true })).toBeVisible();
  await expect(await add('203.0.113.200')).toBeHidden();
  await expect(item('203.0.113.200').getByText('Primary', { exact: true })).toHaveCount(0);
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'machine-addresses');

  await item('203.0.113.200').getByRole('button', { name: 'Make primary' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Make primary' }).click();
  await expect(item('203.0.113.200').getByText('Primary', { exact: true })).toBeVisible();
  await item('203.0.113.200').getByRole('button', { name: 'Label' }).click();
  await page.getByRole('dialog').getByLabel('Label').fill('Mail');
  await page.getByRole('button', { name: 'Save label' }).click();
  await expect(item('203.0.113.200').getByText('Mail')).toBeVisible();
  await item('2001:db8::20').getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Remove' }).click();
  await expect(item('2001:db8::20')).toHaveCount(0);

  // The address of another machine is refused.
  const dialog = await add('203.0.113.2');
  await expect(page.getByText('203.0.113.2 already belongs to machine-02')).toBeVisible();
  await expect(dialog).toBeVisible();
});

test('shows what was detected, and where it comes from', async ({ page }) => {
  await openPage(page, '/');
  await openMachine(page, 'atlas');
  await expect(page.getByText('Detected on the machine')).toBeVisible();
  await expect(detail(page, 'CPU threads').getByRole('button')).toHaveCount(0);
  await expect(detail(page, 'Role').getByRole('button')).toHaveCount(0);
  await expect(page.getByRole('link', { name: '1 disk' })).toBeVisible();
  await expect(page.getByText('Public IPv4').locator('..')).toContainText('192.0.2.10');
  await expect(page.getByText('Public IPv6').locator('..')).toContainText('2001:db8::10');
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'machine-detected');
  await page.getByRole('tab', { name: 'Addresses' }).click();
  const group = (name: string) => page.getByRole('region', { name }).getByRole('listitem');
  await expect(page.getByRole('heading', { level: 3 })).toHaveText(['Public', 'Tailscale', 'Private']);
  await expect(group('Public addresses')).toContainText([/192\.0\.2\.10.*Primary/, /2001:db8::10.*Primary/]);
  await expect(group('Public addresses').first()).toContainText('Reverse DNS: atlas.example.dev');
  await expect(group('Public addresses').last()).toContainText('In the range 2001:db8::/64');
  await expect(group('Public addresses').first()).not.toContainText('looked up');
  await group('Public addresses')
    .first()
    .getByText(/Reverse DNS/)
    .locator('span')
    .hover();
  await expect(page.getByRole('tooltip')).toContainText('Last looked up');
  await expect(group('Public addresses').last()).toContainText('Reverse DNS: none');
  const [network, anchor] = [group('Private addresses').first(), group('Private addresses').last()];
  await expect(network).toContainText("The provider's private network on eth1");
  await expect(anchor).toContainText("The provider's internal address on eth0");
  await expect(anchor).not.toContainText('Reverse DNS');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'machine-detected-addresses');
});

test('answers a machine that does not exist', async ({ page }) => {
  const response = await page.request.get('/machines/00000000-0000-4000-8000-000000000000');
  expect(response.status()).toBe(404);
  expect((await page.request.get('/machines/no-id')).status()).toBe(404);
});
