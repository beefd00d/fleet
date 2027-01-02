import type { Locator } from '@playwright/test';
import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { location, machine, role, setting } from '../../src/server/database/schema';
import { logServersKey } from '../../src/server/logServers/logServers';
import { hasMachine, saveLogCounts, saveLogErrors, type ErrorGroup } from '../../src/server/logs/logSnapshots';
import { StepFailure, succeeded, type Step } from '../../src/worker/jobContext';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  expectReadableText,
  openPage,
  takeScreenshot,
  test,
} from './helpers';
import { work } from './playWorker';

const ids = {
  atlas: '00000000-0000-4000-8000-000000000001',
  cobalt: '00000000-0000-4000-8000-000000000002',
} as const;
const atlasPath = `/machines/${ids.atlas}?tab=errors`;

function prepare(database: Database) {
  const primaryRoleId = database.select().from(role).where(eq(role.code, 'app')).get()?.id;
  const place = database.update(location).set({ inUse: true }).where(eq(location.unlocode, 'US NYC')).returning().get();
  for (const [index, name] of (['atlas', 'cobalt'] as const).entries()) {
    database
      .insert(machine)
      .values({
        id: ids[name],
        name,
        kind: 'vps',
        lifecycle: 'active',
        manageLevel: 'manage',
        primaryRoleId,
        locationId: place.id,
        sequence: index + 1,
        identifier: `app0${index + 1}.nyc`,
      })
      .run();
  }
  const servers = [{ machineId: ids.cobalt, address: '100.64.0.2', port: 9427 }];
  database.insert(setting).values({ key: logServersKey, value: servers }).run();
  const now = new Date().toISOString();
  const counts = {
    errors: 1003,
    hidden: 12,
    harmless: 102,
    unclassified: 190,
    serverId: ids.cobalt,
    firstLineAt: now,
    lastLineAt: now,
    countedAt: now,
  };
  saveLogCounts(database, ids.atlas, { counts, problem: null });
  saveLogCounts(database, ids.cobalt, { counts: null, problem: 'No line of this machine has arrived' });
}

const hostile = '<img src=x onerror=alert(1)><script>alert(2)</script>';
const group = (values: Partial<ErrorGroup>): ErrorGroup => ({
  service: 'shop-web-1',
  pattern: 'order <N> failed after <N> ms',
  count: 1000,
  firstAt: new Date(Date.now() - 3_600_000).toISOString(),
  lastAt: new Date().toISOString(),
  sample: 'level=error msg="order 999 failed after 2997 ms"',
  isNew: false,
  ...values,
});
const readGroups: Step = ({ database }) => {
  if (!hasMachine(database, ids.atlas)) throw new StepFailure('The machine is not there');
  saveLogErrors(database, ids.atlas, {
    groups: [
      group({}),
      group({
        service: 'evil',
        pattern: hostile,
        sample: `ERROR ${hostile} ${'x'.repeat(400)}`,
        count: 1,
        isNew: true,
      }),
      group({
        service: 'system/backup',
        pattern: 'copy to <IP4> failed',
        sample: 'copy to 192.0.2.9 failed',
        isNew: null,
      }),
    ],
    isMore: true,
    serverId: ids.cobalt,
    firstLineAt: new Date(Date.now() - 3_600_000).toISOString(),
    lastLineAt: new Date().toISOString(),
    askedAt: new Date().toISOString(),
  });
  return Promise.resolve(succeeded);
};

/** The button turns while the job waits for the worker. */
async function askForErrors(tab: Locator) {
  const button = tab.getByRole('button', { name: 'Show the latest errors' });
  await button.click();
  await expect(button).toHaveClass(/loading/);
}

test('the tab Errors counts, shows the latest when asked, and hides one', async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({ prepare });
  await openPage(page, `${fleet.address}${atlasPath}`);
  const tab = page.getByRole('tabpanel');
  await expect(tab.getByRole('region', { name: 'Last 24 hours' })).toContainText('1,003');
  await expect(tab).toContainText('Hidden by you12');
  await expect(tab).toContainText('Known to be harmless102');
  await expect(tab).toContainText('Container lines without a level190');
  await expect(tab.getByRole('region', { name: 'Known to be harmless' })).toContainText('AF_VSOCK');
  await expect(tab).toContainText('can contain passwords');
  await expectReadableText(page);

  await askForErrors(tab);
  await work(fleet.dataDirectory, { read_log_errors: readGroups });
  const latest = tab.getByRole('region', { name: 'Latest errors' });
  await expect(tab).toContainText('Errors can be missing from this list');
  await expect(latest).toContainText('1,000 times');
  await expect(latest).toContainText('There are more than 50 different errors');
  await expect(latest.getByRole('listitem').filter({ hasText: 'evil' })).toContainText(hostile);
  await expect(latest.getByRole('listitem').filter({ hasText: 'evil' })).toContainText('New');
  await expect(latest.getByRole('listitem').filter({ hasText: 'backup' })).toContainText('Cannot tell if new');
  await expectNoSidewaysScrolling(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'log-errors');

  const shop = latest.getByRole('listitem').filter({ hasText: 'shop-web-1' });
  await shop.getByRole('button', { name: 'Hide' }).click();
  await page.getByRole('menuitem', { name: 'For this machine' }).click();
  await expect(shop).toHaveCount(0);
  const hidden = tab.getByRole('region', { name: 'Hidden messages' });
  await expect(hidden).toContainText('order <N> failed after <N> ms');
  await expectReadableText(page);
  await hidden.getByRole('button', { name: 'Show again' }).click();
  await expect(shop).toHaveCount(1);
  await expect(hidden).toHaveCount(0);
});

test('a machine without an answer shows no number, and a failed reading says why', async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({ prepare });
  await openPage(page, `${fleet.address}/machines/${ids.cobalt}?tab=errors`);
  const tab = page.getByRole('tabpanel');
  await expect(tab).toContainText('Fleet cannot tell how many errors there are');
  await expect(tab.getByRole('region', { name: 'Last 24 hours' })).toHaveCount(0);
  await askForErrors(tab);
  const refuse: Step = () => {
    throw new StepFailure('No log server answered');
  };
  await work(fleet.dataDirectory, { read_log_errors: refuse });
  await expect(tab).toContainText('The errors could not be read');
  await expect(tab).toContainText('No log server answered');
});

test('the dashboard shows the errors of each machine', async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({ prepare });
  await openPage(page, fleet.address);
  await expect(page.getByText('24h errors').locator('visible=true').first()).toBeVisible();
  await expect(page.getByText('1,003 (part of the day)').locator('visible=true').first()).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
});
