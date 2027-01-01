import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { location, machine, role, schedule, sshAccess } from '../../src/server/database/schema';
import { saveAudit } from '../../src/server/detection/savedAudit';
import { parseAudit, taskDefinitions } from '../../src/shared';
import { parseWorkerSettings } from '../../src/server/settings';
import { updatesReader } from '../../src/worker/readMachine/readers/updates';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  takeScreenshot,
  test,
} from './helpers';

type Sections = Record<string, Record<string, unknown>>;
const readSections = (name: string) =>
  (JSON.parse(readFileSync(`tests/recorded/fleetAudit/${name}.json`, 'utf8')) as { sections: Sections }).sections;

function addMachines(database: Database) {
  const place = database.update(location).set({ inUse: true }).where(eq(location.unlocode, 'US NYC')).returning().get();
  const roleId = (code: string) => database.select().from(role).where(eq(role.code, code)).get()?.id;
  const add = (name: string, sequence: number, values: Partial<typeof machine.$inferInsert> = {}) =>
    database
      .insert(machine)
      .values({
        name,
        kind: 'vps',
        lifecycle: 'active',
        manageLevel: 'manage',
        primaryRoleId: roleId('app'),
        locationId: place.id,
        sequence,
        identifier: `app0${sequence}.nyc`,
        ...values,
      })
      .returning()
      .get();
  const target = add('copper', 1);
  add('granite', 1, { kind: 'dedicated', primaryRoleId: roleId('pve'), identifier: 'pve01.nyc' });
  add('cobalt', 1, { isCentral: true, primaryRoleId: roleId('mgt'), identifier: 'mgt01.nyc' });
  database
    .insert(sshAccess)
    .values({
      machineId: target.id,
      host: '100.64.0.9',
      port: 5822,
      username: 'alex',
      method: 'fleet_key',
      hostKey: 'ssh-ed25519 AAAAexample',
      status: 'working',
    })
    .run();
  const { system } = readSections('machine-after-setup');
  const { updates } = readSections('later-checks');
  const seenAt = new Date();
  const known = (value: unknown) => ({ status: 'known', value });
  const waiting = [
    { name: 'docker-ce', installed: '5:29.1.0', available: '5:29.1.3', is_security: true },
    { name: 'nginx', installed: '1.28.0', available: '1.28.1', is_security: false },
    { name: 'openssl', installed: '3.0.13-0ubuntu3.5', available: '3.0.13-0ubuntu3.6', is_security: true },
    { name: 'tzdata', installed: '2026a', available: '2026b', is_security: false },
  ];
  const audit = parseAudit({
    schema_version: 1,
    script_version: '1.7.0',
    generated_at: seenAt.toISOString(),
    sections: {
      system,
      updates: {
        ...updates,
        waiting: known(waiting),
        held: known(['nginx']),
        lists: known({ refreshed_at: seenAt.toISOString() }),
      },
    },
  });
  if (!audit) throw new Error('The audit of the test has a wrong form');
  database.transaction((transaction) => {
    saveAudit(transaction, target.id, audit, seenAt);
    const outside = { answers: [], problems: [], notChecked: [] };
    const settings = parseWorkerSettings({ NODE_ENV: 'test', FLEET_DATA_DIRECTORY: '/nowhere' });
    updatesReader.read(transaction, { machine: target, audit, seenAt, outside, settings });
  });
}

async function openUpdates(page: Page, address: string, name: string) {
  await openPage(page, address);
  await page.getByRole('link', { name, exact: true }).locator('visible=true').click();
  await page.getByRole('tab', { name: 'Updates' }).click();
}

test('says that a machine with a restart window is restarted by Fleet', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    installer: true,
    prepare: (database) => {
      addMachines(database);
      const { first } = taskDefinitions.restart_window;
      database
        .insert(schedule)
        .values({ ...first, taskKey: 'restart_window', enabled: true })
        .run();
    },
  });
  await openUpdates(page, address, 'copper');
  await expect(page.getByText(/Fleet restarts it in its restart window/)).toBeVisible();
  await expect(page.getByText('Fleet does not restart it automatically.')).toHaveCount(0);
});

test('shows what waits, and asks before anything is installed', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addMachines });
  await openUpdates(page, address, 'copper');
  await expect(page.getByText('2 security updates and 2 other updates wait')).toBeVisible();
  await expect(page.getByText(/This machine needs a restart, since/)).toBeVisible();
  await expect(page.getByText('Fleet does not restart it automatically.')).toBeVisible();
  await expect(page.getByText('Ubuntu 24.04 LTS gets security updates until May 31, 2029.')).toBeVisible();
  await expect(page.getByText('Held on the machine, so they are never updated: nginx.')).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'machine-updates');

  const question = page.getByRole('dialog', { name: 'Install security updates?' });
  await page.getByRole('button', { name: 'Install security updates' }).click();
  await expect(question).toContainText('1: openssl.');
  await expect(question).toContainText('Skipped, because they cause longer interruptions: docker-ce.');
  await takeScreenshot(page, 'machine-updates-question');
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect(question).toBeHidden();

  await page.getByRole('button', { name: 'Install all updates' }).click();
  const all = page.getByRole('dialog', { name: 'Install all updates?' });
  await expect(all).toContainText('Docker restarts, and with it the containers on the machine.');
  await expect(all).toContainText('3: docker-ce, openssl, tzdata.');
  await all.getByRole('button', { name: 'Install', exact: true }).click();
  await expect(page).toHaveURL(/\/jobs\//);
});

test('changes when a machine updates itself, and says that it is not there yet', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addMachines });
  await openUpdates(page, address, 'copper');
  const automatic = page.getByRole('region', { name: 'Automatic security updates' });
  await expect(automatic).toContainText('On, daily at a time chosen by the system.');
  await automatic.getByRole('button', { name: 'Change' }).click();
  const time = automatic.getByLabel(/^Time of day/);
  await time.fill('25:00');
  await expect(automatic.getByText('Enter a time such as 03:40')).toBeVisible();
  await expect(automatic.getByRole('button', { name: 'Save' })).toBeDisabled();
  await time.fill('03:40');
  await takeScreenshot(page, 'machine-updates-schedule');
  await automatic.getByRole('button', { name: 'Save' }).click();
  await expect(automatic).toContainText('On, daily at 03:40');
  await expect(automatic).toContainText('The machine does not use this setting yet');
});

test('only shows commands for the central machine and a Proxmox node', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addMachines });
  for (const [name, command] of [
    ['cobalt', 'sudo unattended-upgrade --verbose'],
    ['granite', 'pveupgrade'],
  ] as const) {
    await openUpdates(page, address, name);
    await expect(page.getByText(command)).toBeVisible();
    await expect(page.getByRole('button', { name: /^Install|^Restart/ })).toHaveCount(0);
  }
});
