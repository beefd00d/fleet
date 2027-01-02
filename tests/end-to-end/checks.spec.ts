import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import type { OutsideLook } from '../../src/server/checks/observation';
import { saveResults } from '../../src/server/checks/saveResults';
import { readSubject } from '../../src/server/checks/subject';
import type { Database } from '../../src/server/database/connection';
import { location, machine, machineAddress, role } from '../../src/server/database/schema';
import { startPanel } from '../../src/server/notifications/startPanel';
import { parseWorkerSettings } from '../../src/server/settings';
import { homePortsCheckKey, parseAudit, type Audit } from '../../src/shared';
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

const settings = parseWorkerSettings({ NODE_ENV: 'test', FLEET_DATA_DIRECTORY: '/nowhere', FLEET_ADMIN_USER: 'alex' });

function readRecording(users: string[]): Audit {
  const audit = parseAudit(JSON.parse(readFileSync('tests/recorded/fleetAudit/machine-after-setup.json', 'utf8')));
  const answer = audit?.sections.accounts?.login_users as { value: object[] } | undefined;
  if (!audit || !answer) throw new Error('The recording has another form');
  for (const name of users) {
    const home = `/home/${name}`;
    answer.value.push({ name, user_id: 1001, group_id: 1001, home, shell: '/bin/bash', password: 'set' });
  }
  return audit;
}

function save(
  database: Database,
  name: string,
  audit: Audit | { problem: string },
  { isSetUp = false, answers = [] }: { isSetUp?: boolean; answers?: OutsideLook['answers'] } = {},
) {
  const target = database.select().from(machine).where(eq(machine.name, name)).get();
  if (!target) throw new Error(`No ${name}`);
  const outside = { answers, problems: [], notChecked: ['Not tried from outside: IPv6 2001:db8::7'] };
  database.transaction((transaction) =>
    saveResults(transaction, readSubject(transaction, settings, { machine: target, audit, outside, now: new Date() }), {
      isSetUp,
    }),
  );
}

/** `app01` was set up by Fleet and has a new user, `app02` was there before and no longer responds. */
function prepare(database: Database) {
  const primaryRoleId = database.select().from(role).where(eq(role.code, 'app')).get()?.id;
  const locationId = database.select().from(location).where(eq(location.unlocode, 'US NYC')).get()?.id;
  const common = { kind: 'vps', lifecycle: 'active', manageLevel: 'manage', primaryRoleId, locationId } as const;
  const [first] = database
    .insert(machine)
    .values([
      { ...common, name: 'atlas', identifier: 'app01.nyc', sequence: 1 },
      { ...common, name: 'cobalt', identifier: 'app02.nyc', sequence: 2 },
    ])
    .returning()
    .all();
  database
    .insert(machineAddress)
    .values({
      machineId: first?.id ?? '',
      address: '2001:db8::7',
      family: 'ipv6',
      scope: 'public',
      source: 'entered',
      firstSeenAt: new Date(),
    })
    .run();
  save(database, 'atlas', readRecording([]), { isSetUp: true });
  save(database, 'atlas', readRecording(['mallory', 'a-user-with-a-name-that-is-longer-than-usual']));
  save(database, 'cobalt', readRecording([]));
  save(database, 'cobalt', { problem: 'no response in time' });
}

test('findings are shown worst first, and accepting one ends only that one', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare });
  await openPage(page, `${address}/checks`);
  const list = page.getByRole('list', { name: 'Not as expected' });
  await expect(list.getByRole('listitem').first()).toContainText('Critical');
  await expect(list).toContainText('checks could not run');
  await expect(list).toContainText('Not checked');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'checks');

  const finding = list.getByRole('listitem').filter({ hasText: 'mallory' }).last();
  await expect(finding).toContainText('Someone may have broken in');
  await finding.getByRole('button', { name: 'This is expected' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('mallory, number 1001, with a password');
  await dialog.getByRole('button', { name: 'This is expected' }).click();
  await expect(dialog.getByText('Enter why this is expected')).toBeVisible();
  await dialog.getByLabel('Why is it expected?').fill('I added mallory for the backup');
  await takeScreenshot(page, 'checks-accept');
  await dialog.getByRole('button', { name: 'This is expected' }).click();
  await expect(page.getByText('Saved as expected')).toBeVisible();
  await expect(list).not.toContainText('mallory');
  await expect(list).toContainText('a-user-with-a-name-that-is-longer-than-usual');
  await expect(page.getByText('Reason: I added mallory for the backup')).toBeVisible();
});

test('public SSH that was never closed is one finding on the page, on the tab and in the panel', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet({
    prepare: (database) => {
      startPanel(database);
      prepare(database);
      const answers = [22, 5822].map((port) => {
        const place = { address: '192.0.2.7', family: 'ipv4', port } as const;
        return { ...place, answer: 'open' as const, isSsh: true };
      });
      save(database, 'cobalt', readRecording([]), { answers });
    },
  });
  await openPage(page, `${address}/checks`);
  const sentence = 'Public SSH was never closed: ports 22 and 5822 are open to the internet over IPv4';
  const finding = page
    .getByRole('list', { name: 'Not as expected' })
    .getByRole('listitem')
    .filter({ hasText: 'cobalt' })
    .filter({ hasText: 'SSH' })
    .filter({ hasText: 'Critical' });
  await expect(finding).toHaveCount(1);
  await expect(finding).toContainText('Public SSH was never closed');
  await expect(finding).toContainText('press "Close public SSH"');
  await expect(finding).not.toContainText('broken in');
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'checks-never-closed');
  await page.getByRole('button', { name: /^Notifications/ }).click();
  const entry = page
    .getByRole('dialog', { name: 'Notifications' })
    .getByRole('list', { name: 'From Fleet' })
    .locator('> li')
    .filter({ hasText: 'cobalt' })
    .filter({ hasText: sentence });
  await expect(entry).toHaveCount(1);
  await expect(entry.getByText(sentence)).toHaveCount(1);
  await expect(entry).not.toContainText('broken in');
  await expectReadableText(page);
  await takeScreenshot(page, 'panel-never-closed');
});

test('the tab of a machine shows its checks and asks for a new one', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare });
  await openPage(page, `${address}/checks`);
  await page.getByRole('link', { name: 'atlas' }).first().click();
  await expect(page.getByRole('tab', { name: 'Checks' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('region', { name: 'As expected' })).toContainText('The hostname is the name in Fleet');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'checks-machine');
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(page.getByText('The check has started')).toBeVisible();
});

test('the open ports of a home are shown on a gateway that is not set up, without a button to check it', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet({
    prepare: (database) => {
      prepare(database);
      const gateway = { manageLevel: 'record', hosting: 'home', isHomeGateway: true } as const;
      const changed = database.update(machine).set(gateway).where(eq(machine.name, 'atlas')).returning().get();
      const now = new Date();
      const openPorts = [{ port: 3389, firstSeenAt: now.toISOString(), isFromFirstLook: false }];
      const subject = readSubject(database, settings, {
        machine: changed,
        audit: { problem: 'Only the home address was checked' },
        outside: { answers: [], problems: [], notChecked: [] },
        homeLook: { openPorts, problem: null, notChecked: null },
        now,
      });
      database.transaction((transaction) => saveResults(transaction, subject, { keys: [homePortsCheckKey] }));
    },
  });
  await openPage(page, `${address}/checks`);
  await page.getByRole('list', { name: 'Not as expected' }).getByRole('link', { name: 'atlas' }).first().click();
  await expect(page.getByRole('tab', { name: 'Checks' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('Port 3389 answers at the public address of the home').first()).toBeVisible();
  await expect(page.getByText('mallory')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Check now' })).toHaveCount(0);
});

test('a list that nobody has looked at is accepted as a whole', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    prepare: (database) => {
      prepare(database);
      save(database, 'cobalt', readRecording([]));
    },
  });
  await openPage(page, `${address}/checks`);
  const list = page.getByRole('list', { name: 'Not as expected' });
  await expect(list.getByText(/^\d+ lists to review$/)).toHaveCount(1);
  await list.getByText(/^\d+ lists to review$/).click();
  await takeScreenshot(page, 'checks-review');
  await expectNoSidewaysScrolling(page);
  const users = page
    .getByRole('list', { name: 'Lists to review' })
    .getByRole('listitem')
    .filter({ hasText: 'Users who can log in' });
  await expect(users).toContainText('alex, number 1000');
  await users.getByRole('button', { name: 'This is expected' }).click();
  await page.getByLabel('Why is it expected?').fill('I know them all');
  await page.getByRole('dialog').getByRole('button', { name: 'This is expected' }).click();
  await expect(page.getByText('Saved as expected')).toBeVisible();
  await expect(users).toHaveCount(0);
  const rights = page
    .getByRole('list', { name: 'Lists to review' })
    .getByRole('listitem')
    .filter({ hasText: 'Ways to become root' });
  await rights.getByRole('checkbox', { name: /90-fleet/ }).uncheck();
  await rights.getByRole('button', { name: 'Save review' }).click();
  await expect(page.getByRole('dialog')).toContainText('Fleet will report this as a finding');
  await expect(page.getByRole('dialog')).toContainText('Save this review of cobalt?');
  await page.getByLabel('Why is something here not expected?').fill('I did not add it');
  await page.getByRole('dialog').getByRole('button', { name: 'Save review' }).click();
  await expect(page.getByText('Review saved')).toBeVisible();
  await expect(list.getByText('There is a way to become root that you said is not expected')).toBeVisible();
});

test('the machine that looks from outside is chosen in the settings', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare });
  await openPage(page, `${address}/settings/checks`);
  await page.getByRole('combobox', { name: 'Machine' }).click();
  await pick(page, 'atlas');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved. The next check uses this machine')).toBeVisible();
  await expect(page.getByText('It cannot check right now: Fleet has no working login there')).toBeVisible();
  await page.reload();
  await expect(page.getByTitle('atlas').first()).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'checks-settings');
});
