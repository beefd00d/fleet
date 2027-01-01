import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { benchmarkRun, machine, role, sshAccess } from '../../src/server/database/schema';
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
  await expect(shortTest).toContainText('not rated, because the test was too short');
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

  const networkTest = page.getByRole('region', { name: 'Network test' });
  await networkTest.getByRole('button', { name: 'Change' }).click();
  const save = networkTest.getByRole('button', { name: 'Save' });
  const networkSwitch = networkTest.getByRole('switch', { name: 'Include the network test in benchmarks' });
  await expect(save).toBeDisabled();
  await networkSwitch.click();
  await expect(save).toBeEnabled();
  await networkSwitch.click();
  await expect(save).toBeDisabled();
  await networkSwitch.click();
  await takeScreenshot(page, 'benchmark-network-test');
  await expect(networkTest).toContainText('The network test uses at most');
  await save.click();
  await expect(page.getByText('You turned off the network test for this machine')).toBeVisible();
  await page.getByRole('button', { name: 'Benchmark now' }).click();
  const dialog = page.getByRole('dialog', { name: 'Benchmark now?' });
  await expect(dialog).toContainText('Some providers limit heavy use');
  await takeScreenshot(page, 'benchmark-now');
  await dialog.getByRole('button', { name: 'Start' }).click();
  await expect(page).toHaveURL(/\/jobs\//);
  await expect(page.getByText('Run a benchmark').first()).toBeVisible();
});

test('measures a Proxmox node on the schedule only after the owner saved that', async ({ page, startOwnFleet }) => {
  let id = '';
  const { address } = await startOwnFleet({
    prepare: (database) => {
      id = addRuns(database);
      database.delete(benchmarkRun).run();
      const nodeRole = database.select().from(role).where(eq(role.code, 'pve')).get();
      database.update(machine).set({ kind: 'dedicated', primaryRoleId: nodeRole?.id }).run();
    },
  });
  await openPage(page, `${address}/machines/${id}?tab=benchmarks`);
  await expect(page.getByText('This machine has never been benchmarked')).toBeVisible();
  const schedule = page.getByRole('region', { name: 'Schedule' });
  await expect(schedule).toContainText('Off. Fleet does not run benchmarks on a schedule.');
  await schedule.getByRole('button', { name: 'Change' }).click();
  const isMeasured = schedule.getByRole('switch', { name: 'Benchmark this node on schedule' });
  await isMeasured.click();
  await schedule.getByRole('button', { name: 'Cancel' }).click();
  await schedule.getByRole('button', { name: 'Change' }).click();
  await expect(isMeasured).not.toBeChecked();
  await isMeasured.click();
  await schedule.getByRole('button', { name: 'Save' }).click();
  await expect(schedule).toContainText('On. ');
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'benchmarks-never-measured');
  await schedule.getByRole('button', { name: 'Change' }).click();
  await expect(isMeasured).toBeChecked();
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
  const locations = page.getByRole('region', { name: 'Locations' });
  await locations.getByRole('button', { name: 'Edit London' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit the location' });
  const server = dialog.getByLabel('iperf3 server');
  const keep = dialog.getByRole('button', { name: 'Change' });
  await server.fill('speed.example.dev;id');
  await keep.click();
  await expect(dialog.getByText('Enter a hostname, such as speed.example.dev')).toBeVisible();
  await server.fill('speedtest.nyc1.us.leaseweb.net');
  await keep.click();
  await expect(dialog.getByText('Another location already uses this server')).toBeVisible();
  await server.fill('speed.example.dev');
  await dialog.getByLabel('Last port').fill('1');
  await keep.click();
  await expect(dialog.getByText('The last port must not be lower than the first')).toBeVisible();
  await dialog.getByLabel('Last port').fill('5209');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await takeScreenshot(page, 'benchmark-location');
  await keep.click();
  await expect(dialog).toBeHidden();
  await locations.getByRole('button', { name: 'Remove New York' }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved')).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'benchmark-settings');
  await page.reload({ waitUntil: 'networkidle' });
  await expect(limit).toHaveValue('4');
  await expect(locations.getByRole('listitem')).toHaveText([/speed\.example\.dev, ports 5200 to 5209/, /Singapore/]);

  await page.getByRole('button', { name: 'Fill in the defaults' }).click();
  await expect(locations.getByRole('listitem')).toHaveCount(3);
  await expect(limit).toHaveValue('10');
  await locations.getByRole('button', { name: 'Add a location' }).click();
  const added = page.getByRole('dialog', { name: 'Add a location' });
  await added.getByLabel('Name', { exact: true }).fill('Paris');
  await added.getByLabel('iperf3 server').fill('paris.example.dev');
  await added.getByRole('button', { name: 'Add' }).click();
  await expect(locations.getByRole('listitem')).toHaveCount(4);
  // Only the button of the page saves, so the next page has none of this.

  // The form follows what is saved elsewhere, also under an open window, whose location can then be another one.
  await page.reload({ waitUntil: 'networkidle' });
  await locations.getByRole('button', { name: 'Edit Singapore' }).click();
  const other = await page.context().newPage();
  await openPage(other, `${address}/settings/benchmarks`);
  await other.getByRole('button', { name: 'Remove Singapore' }).click();
  await other.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(other.getByText('Saved')).toBeVisible();
  await other.close();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })));
  await expect(dialog.getByText('The locations were changed on another page')).toBeVisible();
  await expect(keep).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(locations.getByRole('listitem')).toHaveCount(1);
  await expect(locations.getByRole('button', { name: 'Remove' })).toBeDisabled();
});
