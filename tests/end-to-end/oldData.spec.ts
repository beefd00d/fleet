import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { job } from '../../src/server/database/schema';
import { databaseFileIn } from '../../src/server/settings';
import type { RunningFleet } from '../startFleet';
import { expect, openPage, test } from './helpers';
import { addManyMachines } from './manyMachines';

const slowAnswerMilliseconds = 600;
/** Longer than the pages need to notice the end of a job while one waits or runs, and to read again. */
const noticeMilliseconds = 3000;

const withDatabase = ({ dataDirectory }: RunningFleet, change: (database: Database) => void) => {
  const database = openDatabase(databaseFileIn(dataDirectory));
  change(database);
  database.$client.close();
};
const queueJob = (database: Database) => void database.insert(job).values({ type: 'read_domains' }).run();

const slowDown = (page: Page) =>
  page.route(/_serverFn/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, slowAnswerMilliseconds));
    await route.continue().catch(() => undefined);
  });

/** Looks at every picture that the browser draws, and counts those without the content of a page. */
const watchForEmptyPage = (page: Page) =>
  page.evaluate(() => {
    const watched = window as unknown as { emptyPictures: number };
    watched.emptyPictures = 0;
    const look = () => {
      // React hides what waits for data, and then it has no visible text.
      if (!document.querySelector('main')?.innerText.trim()) watched.emptyPictures += 1;
      requestAnimationFrame(look);
    };
    look();
  });
const countEmptyPictures = (page: Page) =>
  page.evaluate(() => (window as unknown as { emptyPictures: number }).emptyPictures);

const endJob = (database: Database) =>
  void database.update(job).set({ status: 'succeeded', finishedAt: new Date() }).where(eq(job.status, 'queued')).run();

const situations: {
  name: string;
  begin?: (database: Database) => void;
  end?: (database: Database) => void;
  isQuick?: boolean;
}[] = [
  { name: 'no job waits' },
  { name: 'a job waits', begin: queueJob },
  { name: 'a job has just ended', begin: queueJob, end: endJob },
  { name: 'a job ends and the page is still being read', begin: queueJob, end: endJob, isQuick: true },
];
for (const { name, begin, end, isQuick = false } of situations) {
  test(`never shows an empty page and keeps the place on it while ${name}`, async ({ page, startOwnFleet }) => {
    const fleet = await startOwnFleet({
      prepare: (database) => {
        addManyMachines(database);
        begin?.(database);
      },
    });
    await openPage(page, fleet.address);
    const heading = page.locator('.ant-page-header-heading');
    const link = page.getByRole('link', { name: 'machine-40', exact: true }).locator('visible=true');
    await slowDown(page);
    await link.scrollIntoViewIfNeeded();
    await watchForEmptyPage(page);
    const place = await page.evaluate(() => window.scrollY);
    expect(place).toBeGreaterThan(300);
    // The page is read before the click, or is still being read at the click.
    await link.hover();
    await page.waitForTimeout(isQuick ? slowAnswerMilliseconds / 2 : noticeMilliseconds);
    if (end) withDatabase(fleet, end);
    await link.click();
    await expect(heading).toContainText('machine-40');
    await page.goBack();
    await expect(link).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(place);
    await page.goForward();
    await expect(heading).toContainText('machine-40');
    expect(await countEmptyPictures(page)).toBe(0);
  });
}

test.describe('after the sign-in was taken away', () => {
  test.use({ expectedStatuses: [403] });
  test('says that Fleet does not let the owner in any more, and asks no more', async ({ page, startOwnFleet }) => {
    const { address, dataDirectory } = await startOwnFleet({ prepare: queueJob });
    await openPage(page, address);
    // This page asks for the job and its output each second.
    const database = openDatabase(databaseFileIn(dataDirectory));
    const jobId = database.select().from(job).get()?.id;
    database.$client.close();
    await openPage(page, `${address}/jobs/${jobId}`);
    let refused = 0;
    // As after the owner's login was taken away.
    await page.route(/_serverFn/, (route) => {
      refused += 1;
      return route.fulfill({ status: 403, contentType: 'text/plain; charset=utf-8', body: 'You may not use Fleet.' });
    });
    const notice = page.getByText('You are not signed in to Fleet any more');
    await expect(notice).toBeVisible();
    await expect(page.getByText('You may not use Fleet.')).toBeVisible();
    // Those that were under way when the first was refused.
    await page.waitForTimeout(1000);
    const before = refused;
    await page.waitForTimeout(10_000);
    expect(refused).toBe(before);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.getByRole('button', { name: 'Reload' }).click();
    await expect(page.getByText('Waiting for its turn').first()).toBeVisible();
    await expect(notice).toBeHidden();
  });
});
