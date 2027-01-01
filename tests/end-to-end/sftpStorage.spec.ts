import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { location, machine, role } from '../../src/server/database/schema';
import { claimJob } from '../../src/server/jobs/claimJob';
import { databaseFileIn, parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { jobStepKeys } from '../../src/shared';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { runJob } from '../../src/worker/runJob';
import { checkSftpFolders } from '../../src/worker/sftp/checkSftpFolders';
import { checkSftpLogin } from '../../src/worker/sftp/checkSftpLogin';
import { checkSftpSpace } from '../../src/worker/sftp/checkSftpSpace';
import { createFakeSftp, spaceExtension } from '../fakeSftp';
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
import { addFleetKeys } from './playWorker';

const secretKey = 'a1'.repeat(32);
const { signal } = new AbortController();
const secondsPerDay = 86_400;
const now = () => Math.floor(Date.now() / 1000);
const keyOf = (letter: string) => `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${letter.repeat(43)}`;
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function expectToFit(page: Page) {
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
}

let programs: string;
const pathBefore = process.env.PATH;
test.beforeEach(() => {
  programs = mkdtempSync(join(tmpdir(), 'fleet-programs-'));
  process.env.PATH = `${programs}:${pathBefore}`;
});
test.afterEach(() => {
  process.env.PATH = pathBefore;
  rmSync(programs, { recursive: true });
});

/** The code of the worker itself, with other programs for `ssh`. */
async function playWorker(
  dataDirectory: string,
  play: (database: Database, settings: WorkerSettings) => Promise<unknown>,
) {
  const database = openDatabase(databaseFileIn(dataDirectory));
  try {
    await play(database, parseWorkerSettings({ FLEET_DATA_DIRECTORY: dataDirectory, FLEET_SECRET_KEY: secretKey }));
  } finally {
    database.$client.close();
  }
}
const workOnce = (dataDirectory: string) =>
  playWorker(dataDirectory, async (database, settings) => {
    const job = claimJob(database, Object.keys(jobStepKeys));
    if (!job) throw new Error('There is no job in the queue');
    await runJob(job, { database, settings, definitions: jobDefinitions, stopping: signal });
  });

test('enters the login of SFTP storage, and shows what Fleet sees there', async ({ page, startOwnFleet }) => {
  test.slow();
  const storage = createFakeSftp(programs);
  const showKey = (letter: string) =>
    writeFileSync(join(programs, 'ssh-keyscan'), `#!/bin/sh\necho "127.0.0.1 ${keyOf(letter)}"\n`, { mode: 0o700 });
  showKey('A');
  let machineId = '';
  const { address, dataDirectory } = await startOwnFleet({
    environment: { FLEET_SECRET_KEY: secretKey },
    prepare: (database) => {
      const locationId = database.select().from(location).where(eq(location.city, 'London')).get()?.id ?? null;
      const primaryRoleId = database.select().from(role).where(eq(role.code, 'sto')).get()?.id ?? null;
      const shared = { lifecycle: 'active' as const, locationId, primaryRoleId, termMonths: 12 };
      database
        .insert(machine)
        .values({ name: 'atlas', kind: 'vps', priceCents: 6000, ...shared })
        .run();
      machineId = database
        .insert(machine)
        .values({
          name: 'vault',
          kind: 'sftp',
          manageLevel: 'record',
          priceCents: 4800,
          ...shared,
        })
        .returning()
        .get().id;
      addFleetKeys(database);
    },
  });
  const tasks = () =>
    playWorker(dataDirectory, async (database, settings) => {
      const reading = { database, settings, signal, machineId };
      for (const task of [checkSftpLogin, checkSftpFolders, checkSftpSpace]) await task(reading);
    });

  await openPage(page, address);
  await expect(page.getByText('$9.00').filter({ visible: true }).first()).toBeVisible();

  const machinePage = `${address}/machines/${machineId}`;
  await openPage(page, `${machinePage}?tab=checks`);
  await expect(page.getByText('Fleet checks this storage once you entered its login on the tab Storage')).toBeVisible();
  await openTab(page, 'Storage');
  await expect(page.getByText('ssh-ed25519', { exact: false }).filter({ visible: true }).first()).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'sftp-login');
  await page.getByText('Ed25519', { exact: true }).hover();
  await expectReadableText(page);
  await page.getByText('The same key in the form RFC 4716').click();
  await expect(page.getByText('BEGIN SSH2 PUBLIC KEY')).toBeVisible();
  await expectToFit(page);

  const login = page.getByRole('region', { name: 'Login', exact: true });
  await login.getByLabel('Host').fill('-oProxyCommand=id');
  await login.getByLabel('User').fill('backup');
  await login.getByRole('radio', { name: 'A password' }).check();
  await button(page, 'Save and read the fingerprint').click();
  await expect(login.getByText('Enter a host name or an IP address')).toBeVisible();
  await expect(login.getByText('Enter the password')).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'sftp-password');
  await login.getByLabel('Host').fill('127.0.0.1');
  await login.getByLabel('Port').fill(new URL(address).port);
  await login.getByRole('textbox', { name: 'Password' }).fill('correct horse');
  await button(page, 'Save and read the fingerprint').click();
  await expect(page.getByText('Fleet asks the storage for its fingerprint now')).toBeVisible();
  await workOnce(dataDirectory);
  await expect(page.getByText('Compare the fingerprint of the storage')).toBeVisible();
  await expect(page.getByText(/^SHA256:/)).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'sftp-fingerprint');

  const folders = {
    '.': [
      { name: 'shop', type: 'folder' as const },
      { name: 'photos', type: 'folder' as const },
    ],
    shop: [{ name: 'a.sql', time: now() - 3 * secondsPerDay }],
  };
  storage.set({ folders, extensions: [spaceExtension], space: [1000, 100, 100] });
  await button(page, 'Confirm the fingerprint').click();
  await button(page, 'Yes, it is the same').click();
  await expect(page.locator('.ant-alert-title', { hasText: 'Fleet logs in now' })).toBeVisible();
  await workOnce(dataDirectory);
  await expect(page.getByText(/^The login works, last tried/)).toBeVisible();
  // The server says its size itself, so nobody is asked for it before Fleet has read it.
  const seen = page.getByRole('region', { name: 'What Fleet sees' });
  await expect(seen).toContainText('Fleet has not read it yet');
  await expect(button(page, 'Save the size')).toBeHidden();
  const watched = page.getByRole('region', { name: 'Watched folders' });
  await watched.getByRole('combobox', { name: 'Folder' }).fill('long-'.repeat(51));
  // Not its contrast: antd lays an invisible copy of the text under the field.
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await watched.getByRole('combobox', { name: 'Folder' }).fill('sh');
  await pick(page, 'shop');
  await watched.getByLabel('What is in it?').fill('database');
  await button(page, 'Watch this folder').click();
  await expect(watched.getByText('Not known now')).toBeVisible();
  await tasks();
  await openPage(page, `${machinePage}?tab=storage`);
  await expect(watched.getByText('database (shop)')).toBeVisible();
  await expect(watched.getByText('No new files', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'What Fleet sees' })).toContainText('900 GB used of 1000 GB');
  await expectToFit(page);
  await takeScreenshot(page, 'sftp-storage-watched');

  await openPage(page, `${machinePage}?tab=checks`);
  await expect(page.getByText('No new files in database (shop)')).toBeVisible();
  await expect(page.getByText('85% or more of the storage is full')).toBeVisible();
  await expectToFit(page);

  // A server that does not say its size, and a new backup.
  storage.set({ folders: { ...folders, shop: [{ name: 'b.sql', time: now() }] } });
  await tasks();
  await openPage(page, `${machinePage}?tab=storage`);
  await expect(watched.getByText('New files arrive')).toBeVisible();
  await expect(button(page, 'Save the size')).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'sftp-size');

  storage.set({ folders: {}, messages: ['debug1: Next authentication method: password'], endsWith: 5 });
  await tasks();
  await openPage(page, `${machinePage}?tab=storage`);
  await expect(page.getByText('The storage refused the login')).toBeVisible();
  await expect(page.locator('.ant-page-header')).toContainText('Critical finding');
  await expectToFit(page);
  await takeScreenshot(page, 'sftp-refused');
  storage.set({ folders: {}, messages: ['Host key verification failed.'], endsWith: 255 });
  await button(page, 'Test again').click();
  await expect(page.locator('.ant-alert-title', { hasText: 'Fleet logs in now' })).toBeVisible();
  await workOnce(dataDirectory);
  await expect(page.getByText('The fingerprint of the storage changed')).toBeVisible();
  showKey('B');
  await button(page, 'Read the fingerprint again').click();
  await expect(page.getByText('Fleet asks the storage for its fingerprint now')).toBeVisible();
  await workOnce(dataDirectory);
  await expect(page.getByText('You confirmed before:')).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'sftp-changed');

  await page.getByText('Change or remove the login').click();
  await button(page, 'Remove the login').click();
  await expect(page.getByText('Remove the login?')).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'sftp-remove');

  // Something that the page cannot show must not take away the way to remove it.
  await playWorker(dataDirectory, (database) => {
    database.$client.prepare(`update sftp_endpoint set watched_folders = '[null]'`).run();
    return Promise.resolve();
  });
  // In a tab of its own, because the browser says that something failed, as it should.
  const broken = await page.context().newPage();
  await openPage(broken, `${machinePage}?tab=storage`);
  await expect(broken.getByText('Fleet cannot show this storage')).toBeVisible();
  await expectToFit(broken);
  await takeScreenshot(broken, 'sftp-unreadable');
  await button(broken, 'Remove the login').click();
  await button(broken, 'Remove').click();
  await expect(button(broken, 'Save and read the fingerprint')).toBeVisible();
});
