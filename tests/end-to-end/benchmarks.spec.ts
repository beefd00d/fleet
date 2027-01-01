import type { Database } from '../../src/server/database/connection';
import { benchmarkRun, machine, sshAccess } from '../../src/server/database/schema';
import type { BenchmarkResults } from '../../src/shared';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  expectReadableText,
  openPage,
  takeScreenshot,
  test,
} from './helpers';
import { addManyMachines } from './manyMachines';

const day = 86_400_000;
const machineThen = {
  name: 'atlas',
  provider: 'Example Hosting',
  productName: 'Small plan',
  location: 'New York (nyc)',
  threads: 4,
  cpuModel: 'Example CPU',
  ramMb: 8192,
  diskTotalGb: 80,
  priceCents: 500,
  termMonths: 1,
};

const measured = (speed: number): BenchmarkResults => ({
  cpu: { oneThread: speed, allThreads: speed * 3.8, threads: 4, settings: 'speed' },
  disk: {
    mixed: (['4k', '64k', '512k', '1m'] as const).map((blockSize, index) => ({
      blockSize,
      readOperations: speed * (100 - index * 24),
      writeOperations: speed * (100 - index * 24),
      readMegabytes: speed,
      writeMegabytes: speed,
      seconds: [10, 4, 2.5, 0.4][index] ?? 0,
    })),
    settings: '--size=2G',
  },
  latency: { half: 30 / speed, most: 90 / speed, settings: '--iodepth=1' },
  network: {
    places: [
      {
        name: 'London',
        host: 'speed.example.dev',
        out: { speed: 900, seconds: 10, port: 5201 },
        in: null,
        responseMilliseconds: 80,
        problems: { out: null, in: 'unavailable' },
      },
    ],
    limitBytes: 10e9,
    usedBytes: 7.3e9,
    problem: null,
    settings: '',
  },
  networkNote: null,
  dailyStealPercent: 2.5,
});

/** Seven months: a new version of openssl after the fourth, and the last one slow. */
function addRuns(database: Database, lifecycle: 'active' | 'retired' = 'active') {
  addManyMachines(database, 1);
  const { id: machineId } = database
    .update(machine)
    .set({ kind: 'vps', hosting: 'provider', lifecycle, manageLevel: 'manage', trafficUnmetered: true })
    .returning({ id: machine.id })
    .get();
  const wayIn = { host: '100.64.0.9', port: 22, username: 'root', hostKey: 'ssh-ed25519 AAAAexample' };
  database
    .insert(sshAccess)
    .values({ machineId, method: 'fleet_key', status: 'working', ...wayIn })
    .onConflictDoNothing()
    .run();
  const firstRun = Date.now() - 220 * day;
  [400, 410, 395, 405, 440, 450, 445, 260].forEach((speed, index) => {
    const startedAt = new Date(firstRun + index * 30 * day);
    database
      .insert(benchmarkRun)
      .values({
        machineId,
        startedAt,
        finishedAt: startedAt,
        trigger: index === 0 ? 'setup' : 'schedule',
        status: 'ok',
        testVersion: '1',
        toolVersions: { fio: '3.36', iperf3: '3.16', openssl: index < 4 ? '3.0.13' : '3.5.1' },
        loadBefore: 0.12,
        stealPercent: 1.2,
        results: measured(speed),
        machineThen,
      })
      .run();
  });
  database
    .insert(benchmarkRun)
    .values({
      machineId,
      startedAt: new Date(),
      finishedAt: new Date(),
      trigger: 'manual',
      status: 'skipped',
      skipReason: 'The machine is busy: load 4.20 on 4 threads, and the CPU is used 97%',
      testVersion: 'unknown',
      machineThen,
    })
    .run();
  return machineId;
}

test('shows the speed of a machine over time and starts a benchmark', async ({ page, startOwnFleet }) => {
  let id = '';
  const { address } = await startOwnFleet({
    prepare: (database) => {
      id = addRuns(database);
    },
  });
  await openPage(page, `${address}/machines/${id}?tab=benchmarks`);
  const results = page.getByRole('region', { name: 'Results' });
  await expect(results.getByRole('img')).toHaveCount(10);
  const chart = results.getByRole('figure').filter({ hasText: 'CPU, one thread' });
  await expect(chart).toContainText('260 MB/s');
  await expect(chart).toContainText('slower than usual');
  await chart.getByRole('img').hover({ position: { x: 50, y: 40 } });
  await expect(chart).toContainText('400 MB/s');
  const shortTest = results.getByRole('figure').filter({ hasText: 'Disk, 1 MB blocks' });
  await expect(shortTest).toContainText('over 0.4 s');
  await expect(shortTest).toContainText('not judged, because the test was too short');
  await expect(results.getByRole('figure').filter({ hasText: 'Network, from London' })).toContainText(
    'Unavailable: the server was busy',
  );
  const runs = page.getByRole('region', { name: 'Runs' });
  const skipReason = runs.getByText('The machine is busy: load 4.20');
  await skipReason.scrollIntoViewIfNeeded();
  // Whole, also on a phone.
  await expect(skipReason).toBeInViewport({ ratio: 1 });
  await expect(runs).toContainText('Example Hosting, Small plan, New York (nyc), 4 threads');
  await expect(runs).toContainText('$5.00 for 1 month');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'benchmarks');
  await results.getByText('Table', { exact: true }).click();
  await expect(results.getByRole('columnheader', { name: 'CPU, one thread (MB/s)' })).toBeVisible();
  await expect(results.getByRole('cell', { name: '260 (slow)' })).toBeVisible();

  await page.getByRole('switch', { name: 'Network test' }).click();
  await expect(page.getByText('You turned the network test off for this machine')).toBeVisible();
  await page.getByRole('button', { name: 'Benchmark now' }).click();
  const dialog = page.getByRole('dialog', { name: 'Benchmark now?' });
  await expect(dialog).toContainText('Some providers limit heavy use');
  await takeScreenshot(page, 'benchmark-now');
  await dialog.getByRole('button', { name: 'Measure' }).click();
  await expect(page).toHaveURL(/\/jobs\//);
  await expect(page.getByText('Run a benchmark').first()).toBeVisible();
});

test('keeps the results of a retired machine with its plan and price', async ({ page, startOwnFleet }) => {
  let id = '';
  const { address } = await startOwnFleet({
    prepare: (database) => {
      id = addRuns(database, 'retired');
    },
  });
  await openPage(page, `${address}/machines/${id}?tab=benchmarks`);
  await expect(page.getByText('This machine is retired. Earlier results are kept here.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Benchmark now' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Results' }).getByRole('img')).toHaveCount(10);
  const runs = page.getByRole('region', { name: 'Runs' });
  await expect(runs).toContainText('Small plan');
  await expect(runs).toContainText('$5.00 for 1 month');
});

test('changes the limit and the locations of the network test', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    prepare: (database) => {
      addManyMachines(database, 1);
    },
  });
  await openPage(page, `${address}/settings/benchmarks`);
  const limit = page.getByLabel('Traffic limit per run');
  await limit.fill('1e2');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Enter a whole number of gigabytes')).toBeVisible();
  await limit.fill('0');
  await expect(page.getByText('Enter 1 to 100 GB')).toBeVisible();
  await limit.fill('4');
  const first = page.getByRole('group', { name: 'Location 1' });
  await first.getByLabel('iperf3 server').fill('speed.example.dev;id');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Enter a hostname, such as speed.example.dev')).toBeVisible();
  await first.getByLabel('iperf3 server').fill('speed.example.dev');
  await page.getByRole('button', { name: 'Remove location 3' }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved')).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'benchmark-settings');
  await page.reload({ waitUntil: 'networkidle' });
  await expect(limit).toHaveValue('4');
  await expect(first.getByLabel('iperf3 server')).toHaveValue('speed.example.dev');
  await expect(page.getByRole('group', { name: 'Location 3' })).toHaveCount(0);
});
