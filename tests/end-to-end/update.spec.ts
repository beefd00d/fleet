import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from '@playwright/test';
import { openDatabase } from '../../src/server/database/connection';
import { writeSavedSetting } from '../../src/server/savedSettings';
import { findFreePort, ownerLogin, startFleet, startProcess } from '../startFleet';
import { openPage } from './helpers';

const newer = '99.0.0';
const installed = '0.0.9';

/** A Fleet of its own for each test, because an update changes it. The test plays the updater on the machine. */
async function prepareFleet() {
  const directory = mkdtempSync(join(tmpdir(), 'fleet-update-'));
  const hostDirectory = join(directory, 'host');
  const dataDirectory = join(directory, 'data');
  for (const folder of [join(hostDirectory, 'request'), join(hostDirectory, 'status'), dataDirectory]) {
    mkdirSync(folder, { recursive: true });
  }
  const writeStatus = (name: string, value: unknown) =>
    writeFileSync(join(hostDirectory, 'status', name), JSON.stringify(value));
  const installedVersion = {
    version: installed,
    built: false,
    installedAt: new Date().toISOString(),
    previous: null,
  };
  writeStatus('installed.json', installedVersion);
  const environment = {
    NODE_ENV: 'test',
    FLEET_DEVELOPMENT_LOGIN: ownerLogin,
    FLEET_DATA_DIRECTORY: dataDirectory,
    FLEET_HOST_DIRECTORY: hostDirectory,
    FLEET_PORT: String(await findFreePort()),
  };
  const start = () => startFleet(environment);
  const fleet = await start();
  const databaseFile = join(dataDirectory, 'fleet.sqlite');
  const database = openDatabase(databaseFile);
  writeSavedSetting(database, 'fleet_releases', {
    checkedAt: new Date().toISOString(),
    problem: null,
    releases: [
      {
        version: newer,
        notes: 'Machines can sing now.\n\nMachine setup: changed\n',
        address: 'https://github.com/example/fleet/releases/tag/v99.0.0',
        publishedAt: '2026-12-29T10:00:00.000Z',
        changesMachineSetup: true,
      },
    ],
  });
  database.$client.close();
  const worker = await startProcess('dist/worker/main.js', environment, 'The worker is ready');
  return {
    fleet,
    worker,
    start,
    writeStatus,
    installedVersion,
    databaseFile,
    requestFile: join(hostDirectory, 'request', 'version'),
    remove: () => rmSync(directory, { recursive: true }),
  };
}

test('updates, connects again after the restart, and says how it went', async ({ page }) => {
  const { fleet, worker, start, writeStatus, requestFile, remove } = await prepareFleet();
  let running = fleet;
  try {
    await page.goto(fleet.address);
    await page.getByRole('link', { name: 'See what changed' }).click();
    await expect(page.getByText('Machines can sing now.')).toBeVisible();
    await expect(page.getByText("Also changes this machine's setup")).toBeVisible();
    await expect(page.getByText('Machine setup: changed')).toHaveCount(0);
    await expect(page.getByText('git pull && ./bootstrap/install.sh root@<ip>', { exact: true })).toBeVisible();
    await expect(
      page.getByText('git pull && ./bootstrap/install.sh --admin-user <user> root@<Tailscale address>', {
        exact: true,
      }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Update Fleet' }).click();
    await expect(page.getByText(`Changing to Fleet ${newer}`)).toBeVisible();
    await expect.poll(() => existsSync(requestFile)).toBe(true);
    expect(readFileSync(requestFile, 'utf8')).toBe(newer);

    const report = {
      action: 'update',
      version: newer,
      from: installed,
      phase: 'starting',
      result: null as string | null,
      message: '',
      changesMachineSetup: true,
      startedAt: new Date().toISOString(),
      finishedAt: null as string | null,
    };
    writeStatus('update.json', report);
    await fleet.stop();
    await expect(page.getByText('Fleet is restarting')).toBeVisible();
    running = await start();
    await expect(page.getByText('This page updates automatically')).toBeVisible();
    writeStatus('update.json', {
      ...report,
      result: 'succeeded',
      message: `Fleet ${newer} is installed.`,
      finishedAt: new Date().toISOString(),
    });
    await expect(page.getByText(`Fleet ${newer} is installed.`)).toBeVisible();
    await expect(page.getByText(`Changing to Fleet ${newer}`)).toBeHidden();
  } finally {
    await worker.stop();
    await running.stop();
    remove();
  }
});

test('says that it goes back, also with the database from before the update', async ({ page }) => {
  const { fleet, worker, writeStatus, databaseFile, remove } = await prepareFleet();
  try {
    // The older database still has the request of the update.
    const database = openDatabase(databaseFile);
    const requestedAt = new Date(Date.now() - 60_000).toISOString();
    writeSavedSetting(database, 'fleet_update', { version: newer, requestedAt, isRunning: true, problem: null });
    database.$client.close();
    writeStatus('update.json', {
      action: 'go_back',
      version: installed,
      from: newer,
      phase: 'checking',
      result: null,
      message: '',
      changesMachineSetup: false,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    });
    await page.goto(`${fleet.address}/settings/updates`);
    await expect(page.getByText(`Going back to Fleet ${installed}`)).toBeVisible();
    await expect(page.getByText(`Changing to Fleet ${newer}`)).toBeHidden();
  } finally {
    await worker.stop();
    await fleet.stop();
    remove();
  }
});

test('asks for the setup of the machine only until it was run', async ({ page }) => {
  const { fleet, worker, writeStatus, installedVersion, remove } = await prepareFleet();
  try {
    const now = new Date().toISOString();
    const message = `Fleet ${newer} is installed.`;
    writeStatus('update.json', {
      action: 'update',
      version: newer,
      from: installed,
      phase: 'checking',
      result: 'succeeded',
      message,
      changesMachineSetup: true,
      startedAt: now,
      finishedAt: now,
    });
    const notice = page.getByRole('alert').filter({ hasText: message });
    await page.goto(`${fleet.address}/settings/updates`);
    await expect(notice).toContainText('git pull');
    writeStatus('installed.json', { ...installedVersion, setupVersion: newer });
    await page.reload();
    await expect(notice).toBeVisible();
    await expect(notice).not.toContainText('git pull');
  } finally {
    await worker.stop();
    await fleet.stop();
    remove();
  }
});

test('does not call a failed restore a failed update', async ({ page }) => {
  const { fleet, worker, writeStatus, remove } = await prepareFleet();
  try {
    writeStatus('update.json', {
      action: 'restore',
      version: installed,
      from: installed,
      phase: 'undoing',
      result: 'undone',
      message: 'The backup is damaged.',
      changesMachineSetup: false,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    });
    await page.goto(`${fleet.address}/settings/updates`);
    await expect(page.getByText('The restored backup did not work and was undone')).toBeVisible();
    await expect(page.getByText(`Fleet ${installed} did not work`)).toBeHidden();
  } finally {
    await worker.stop();
    await fleet.stop();
    remove();
  }
});

test('makes a backup and shows it', async ({ page }) => {
  const { fleet, worker, remove } = await prepareFleet();
  try {
    await openPage(page, `${fleet.address}/settings/backups`);
    await expect(page.getByRole('button', { name: 'Backups and restore' })).toBeVisible();
    await page.getByRole('button', { name: 'Back up now' }).click();
    await expect(page.getByText(/^manual-.*\.sqlite$/)).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await expect(page.getByText('Backups of Pulse')).toBeHidden();
  } finally {
    await worker.stop();
    await fleet.stop();
    remove();
  }
});

test('asks the machine for a backup of Pulse and shows how it ended', async ({ page }) => {
  const { fleet, worker, writeStatus, requestFile, remove } = await prepareFleet();
  const pulseRequestFile = join(dirname(requestFile), 'pulse-backup');
  const at = new Date().toISOString();
  const problem = 'No backup of Pulse was made. Pulse is stopped.';
  const backup = {
    name: 'pulse-scheduled-2026-12-31T08-30-00.000Z.tar.gz',
    reason: 'scheduled',
    createdAt: '2026-12-31T08:30:00.000Z',
    sizeBytes: 12_300_000,
  };
  const report = {
    runningSince: null,
    last: { action: 'backup', result: 'skipped', message: problem, at },
    backups: [],
  };
  try {
    writeStatus('pulse-backups.json', report);
    await openPage(page, `${fleet.address}/settings/backups`);
    await expect(page.getByText(problem)).toBeVisible();
    await page.getByRole('button', { name: 'Back up now' }).click();
    await expect(page.getByText('Pulse is being backed up')).toBeVisible();
    expect(readFileSync(pulseRequestFile, 'utf8')).toBe('manual');

    writeStatus('pulse-backups.json', { ...report, last: { ...report.last, result: 'succeeded' }, backups: [backup] });
    rmSync(pulseRequestFile);
    await expect(page.getByText(backup.name)).toBeVisible();
    await expect(page.getByText('12.3 MB')).toBeVisible();
    await expect(page.getByText('Pulse is being backed up')).toBeHidden();
    await expect(page.getByText(problem)).toBeHidden();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  } finally {
    await worker.stop();
    await fleet.stop();
    remove();
  }
});
