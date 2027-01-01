import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test as base, type Page } from '@playwright/test';
import { buildHeader } from '../../src/shared';
import { findFreePort, ownerLogin, startFleet, type RunningFleet } from '../startFleet';
import { openPage, prepareDatabase } from './helpers';
import { addManyMachines } from './manyMachines';

/** Long enough for a page that wants to load again to do it. */
const settleMilliseconds = 2500;
const buildLimitMilliseconds = 120_000;
/** Each test starts Fleet two or three times. */
const testLimitMilliseconds = 60_000;

const sources = ['src', 'guides', 'data', 'drizzle', 'dist', 'package.json', 'vite.config.ts', 'tsconfig.json'];

interface RestartingFleet {
  address: string;
  stop: () => Promise<void>;
  start: () => Promise<void>;
  /** Stops it, and starts the other build with the same data and address. */
  update: () => Promise<void>;
}

const test = base.extend<{ fleet: RestartingFleet }, { otherBuild: string }>({
  // A newer version as it could be: every file for the browser has another name, and two server functions too.
  otherBuild: [
    // Playwright reads the names of the fixtures from here, so an empty pattern is the way to ask for none.
    // oxlint-disable-next-line no-empty-pattern
    async ({}, provide) => {
      const directory = mkdtempSync(join(tmpdir(), 'fleet-other-build-'));
      // Tailwind also reads the folders that Git ignores when this file is missing.
      for (const source of [...sources, '.gitignore']) {
        cpSync(source, join(directory, source), { recursive: true });
      }
      symlinkSync(resolve('node_modules'), join(directory, 'node_modules'));
      for (const file of readdirSync(join(directory, 'src'), { recursive: true, encoding: 'utf8' })) {
        const path = join(directory, 'src', file);
        if (!/\.tsx?$/.test(file) || file === 'routeTree.gen.ts') continue;
        writeFileSync(path, readFileSync(path, 'utf8').replace(/\b(fetchMachine|saveMachine)\b/g, '$1Again'));
        if (file.startsWith('components')) appendFileSync(path, 'Object.assign(globalThis, { isOtherBuild: true });\n');
      }
      // Not with pnpm: it would find that the packages belong to another folder, and install them again.
      execFileSync(resolve('node_modules/.bin/vite'), ['build'], {
        cwd: directory,
        stdio: 'pipe',
        env: { ...process.env, NODE_ENV: 'production' },
      });
      await provide(directory);
      rmSync(directory, { recursive: true });
    },
    { scope: 'worker', timeout: buildLimitMilliseconds },
  ],
  fleet: async ({ otherBuild }, provide) => {
    const dataDirectory = mkdtempSync(join(tmpdir(), 'fleet-restart-'));
    await prepareDatabase(dataDirectory, addManyMachines);
    const environment = {
      NODE_ENV: 'test',
      FLEET_DEVELOPMENT_LOGIN: ownerLogin,
      FLEET_DATA_DIRECTORY: dataDirectory,
      FLEET_PORT: String(await findFreePort()),
    };
    let running: RunningFleet | null = await startFleet(environment);
    const { address } = running;
    const stop = async () => {
      await running?.stop();
      running = null;
    };
    await provide({
      address,
      stop,
      start: async () => void (running = await startFleet(environment)),
      update: async () => {
        await stop();
        running = await startFleet(environment, otherBuild);
      },
    });
    await stop();
    rmSync(dataDirectory, { recursive: true });
  },
});

test.describe.configure({ timeout: testLimitMilliseconds });

// One build of the other version is enough, because none of this depends on the size or colors of the screen.
test.skip(({ isMobile, colorScheme }) => isMobile || colorScheme === 'dark', 'The same on every screen');

const countLoads = (page: Page) => {
  const count = { loads: 0 };
  page.on('load', () => (count.loads += 1));
  return count;
};
const errorPage = (page: Page) => page.getByText('This page could not be loaded');
const awayNotice = (page: Page) => page.getByText('Fleet is restarting or cannot be reached');
const reloadedNotice = (page: Page) => page.getByText('This page was loaded again');
/** Also waits until the scripts of the page have run. */
const expectOtherBuild = (page: Page, expected: boolean) =>
  expect.poll(() => page.evaluate(() => 'isOtherBuild' in globalThis)).toBe(expected);
const menu = (page: Page, name: string) => page.getByRole('menuitem', { name });
/** Settings > Updates. The page of the machines has the same name, higher in the menu. */
const fleetUpdates = (page: Page) => menu(page, 'Updates').last();
/**
 * Waits until the entries stand still. A pointer that is on a moving one stays behind and comes to lie on another, and the
 * page of that one is then loaded in advance.
 */
async function openSettings(page: Page) {
  await menu(page, 'Settings').click();
  await expect(menu(page, 'Backups')).toBeVisible();
  await expect(page.locator('.ant-motion-collapse')).toHaveCount(0);
}

const pagesAfterAnUpdate = [
  {
    name: 'a page',
    from: '/',
    open: (page: Page) => menu(page, 'Add a machine'),
    shows: 'Do you already have the machine?',
  },
  {
    name: 'a page of the same group',
    from: '/settings/backups',
    open: (page: Page) => menu(page, 'Setup'),
    shows: 'Reserved names',
  },
  {
    name: 'a page that calls a function with another address',
    from: '/',
    open: (page: Page) => page.locator('.ant-table').getByText('machine-01'),
    shows: 'Inventory',
  },
];

for (const { name, from, open, shows } of pagesAfterAnUpdate) {
  test(`opens ${name} after an update by loading it again`, async ({ page, fleet }) => {
    await openPage(page, fleet.address + from);
    await expectOtherBuild(page, false);
    await fleet.update();
    const count = countLoads(page);
    await open(page).click();
    await expect(reloadedNotice(page)).toBeVisible();
    await expect(page.getByText(shows).first()).toBeVisible();
    await page.waitForTimeout(settleMilliseconds);
    expect(count.loads).toBe(1);
    await expectOtherBuild(page, true);
    await expect(errorPage(page)).toBeHidden();
  });
}

test('does what a button says when the other build can, and then loads the page again', async ({ page, fleet }) => {
  await openPage(page, `${fleet.address}/settings/backups`);
  await fleet.update();
  await page.getByRole('button', { name: 'Back up now' }).click();
  await expect(reloadedNotice(page)).toBeVisible();
  await expect(page.getByText(/^manual-.*\.sqlite$/)).toHaveCount(1);
});

test('keeps what was typed when Fleet runs another version, and says what to do', async ({ page, fleet }) => {
  await openPage(page, fleet.address);
  await page.locator('.ant-table').getByText('machine-01').click();
  await page.getByRole('button', { name: 'Edit Notes' }).click();
  await page.getByRole('textbox', { name: 'Notes' }).fill('A long text');
  await fleet.update();
  const count = countLoads(page);
  await page.getByRole('form', { name: 'Edit Notes' }).getByRole('button', { name: 'Save' }).click();
  await expect(
    page.getByText('Fleet is now running a different version. Reload this page, and look whether this was done'),
  ).toBeVisible();
  await expect(page.getByText('Reload to continue.')).toBeVisible();
  await page.waitForTimeout(settleMilliseconds);
  expect(count.loads).toBe(0);
  await expect(page.getByRole('textbox', { name: 'Notes' })).toHaveValue('A long text');

  await page.getByRole('button', { name: 'Reload' }).click();
  await expect(page.getByRole('button', { name: 'Edit Notes' })).toBeVisible();
  await expectOtherBuild(page, true);
  await page.waitForTimeout(settleMilliseconds);
  await expect(page.getByText('Reload to continue.')).toBeHidden();
});

test('waits for Fleet while it restarts, and then goes on', async ({ page, fleet }) => {
  await openPage(page, fleet.address);
  await fleet.stop();
  const count = countLoads(page);
  await menu(page, 'Add a machine').click();
  await expect(awayNotice(page)).toBeVisible();
  await page.waitForTimeout(settleMilliseconds);
  await expect(errorPage(page)).toBeHidden();
  await fleet.start();
  await expect(page.getByText('Do you already have the machine?')).toBeVisible();
  await expect(awayNotice(page)).toBeHidden();
  expect(count.loads).toBeLessThanOrEqual(1);

  // The dashboard has the data of this page already, so only its code is missing.
  await openPage(page, fleet.address);
  await openSettings(page);
  await fleet.stop();
  await fleetUpdates(page).click();
  await expect(awayNotice(page)).toBeVisible();
  await expect(page.getByText('This page is waiting for Fleet')).toBeVisible();
  await fleet.start();
  await expect(page.getByText("Fleet's version")).toBeVisible();
});

test('does not load the page again before a change has its answer', async ({ page, fleet }) => {
  await openPage(page, `${fleet.address}/settings/backups`);
  await page.route('**/_serverFn/**', async (route) => {
    if (route.request().method() === 'POST') await new Promise((answer) => setTimeout(answer, settleMilliseconds));
    await route.continue();
  });
  await fleet.update();
  const count = countLoads(page);
  await page.getByRole('button', { name: 'Back up now' }).click();
  await expect(page.getByText('The backup is made')).toBeVisible();
  expect(count.loads).toBe(0);
  await expect.poll(() => count.loads).toBe(1);
});

test('finishes a change that waits for Fleet before the error page loads again', async ({ page, fleet }) => {
  // The dashboard has the data of the page Updates already, so only its code is missing.
  await openPage(page, fleet.address);
  await openSettings(page);
  await menu(page, 'Backups').click();
  await expect(page.getByRole('button', { name: 'Back up now' })).toBeVisible();
  await fleet.stop();
  await page.getByRole('button', { name: 'Back up now' }).click();
  await expect(awayNotice(page)).toBeVisible();
  await fleetUpdates(page).click();
  await expect(page.getByText('This page is waiting for Fleet')).toBeVisible();
  const count = countLoads(page);
  await fleet.start();
  await expect(page.getByText('The backup is made')).toBeVisible();
  expect(count.loads).toBe(0);
  await expect(page.getByText("Fleet's version")).toBeVisible();
  await expect.poll(() => count.loads).toBe(1);
});

test('keeps what was typed after leaving a page that waits for Fleet', async ({ page, fleet }) => {
  await openPage(page, fleet.address);
  await page.locator('.ant-table').getByText('machine-01').click();
  await expect(page.getByRole('button', { name: 'Edit Notes' })).toBeVisible();
  await openSettings(page);
  await expect(fleetUpdates(page)).toBeVisible();
  await fleet.stop();
  await fleetUpdates(page).click();
  await expect(page.getByText('This page is waiting for Fleet')).toBeVisible();
  await menu(page, 'Dashboard').click();
  await page.locator('.ant-table').getByText('machine-01').click();
  await page.getByRole('button', { name: 'Edit Notes' }).click();
  await page.getByRole('textbox', { name: 'Notes' }).fill('A long text');
  const count = countLoads(page);
  await fleet.start();
  await expect(awayNotice(page)).toBeHidden();
  await page.waitForTimeout(settleMilliseconds);
  expect(count.loads).toBe(0);
  await expect(page.getByRole('textbox', { name: 'Notes' })).toHaveValue('A long text');
});

test('makes a change once, after the restart', async ({ page, fleet }) => {
  await openPage(page, `${fleet.address}/settings/backups`);
  await fleet.stop();
  await page.getByRole('button', { name: 'Back up now' }).click();
  await expect(awayNotice(page)).toBeVisible();
  await fleet.start();
  await expect(page.getByText('The backup is made')).toBeVisible();
  await expect(page.getByText(/^manual-.*\.sqlite$/)).toHaveCount(1);
});

test('does not send a change again whose answer was lost', async ({ page, fleet }) => {
  await openPage(page, `${fleet.address}/settings/backups`);
  let changes = 0;
  await page.route('**/_serverFn/**', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    changes += 1;
    await route.fetch();
    return route.abort('connectionreset');
  });
  await page.getByRole('button', { name: 'Back up now' }).click();
  await expect(page.getByText('Look whether this was done before you try again')).toBeVisible();
  await page.waitForTimeout(settleMilliseconds);
  expect(changes).toBe(1);
});

test('loads the page again only once', async ({ page, fleet }) => {
  // Every page then seems to be from another build than the answers.
  await page.route('**/_serverFn/**', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), [buildHeader]: 'never the same' } });
  });
  await openPage(page, `${fleet.address}/settings/backups`);
  const count = countLoads(page);
  await page.getByRole('button', { name: 'Back up now' }).click();
  await expect.poll(() => count.loads).toBe(1);
  await page.getByRole('button', { name: 'Back up now' }).click();
  await expect(page.getByText('Reload to continue.')).toBeVisible();
  await page.waitForTimeout(settleMilliseconds);
  expect(count.loads).toBe(1);
});

test('says where the reason of a failure is', async ({ page, fleet }) => {
  await openPage(page, fleet.address);
  await page.route('**/_serverFn/**', (route) =>
    route.fulfill({ contentType: 'application/json', headers: { 'x-tss-serialized': 'true' }, body: 'not JSON' }),
  );
  await page.locator('.ant-table').getByText('machine-01').click();
  await expect(errorPage(page)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("This went wrong in the browser, so Fleet's log says nothing about it")).toBeVisible();
});
