import type { Page } from '@playwright/test';
import { eq, isNull } from 'drizzle-orm';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { notification } from '../../src/server/database/schema';
import { startPanel } from '../../src/server/notifications/startPanel';
import { notify } from '../../src/server/notifications/notify';
import { databaseFileIn } from '../../src/server/settings';
import { showChanges, startWithMachines } from './firewallData';
import { expect, expectNoSidewaysScrolling, expectReadableText, openPage, takeScreenshot, test } from './helpers';
import { done, work } from './playWorker';

const recoveryTitle = 'Shop works again';
const start = {
  ...startWithMachines,
  prepare: (database: Database) => {
    // As after an update that came long before.
    startPanel(database);
    startWithMachines.prepare(database);
    const recovery = { kind: 'recovery', severity: null, machineId: null, body: 'Down for 4 minutes.' } as const;
    notify(database, { dedupeKey: 'shop', title: recoveryTitle, ...recovery });
  },
};

function change(dataDirectory: string, save: (database: Database) => void) {
  const database = openDatabase(databaseFileIn(dataDirectory));
  save(database);
  database.$client.close();
}
const countUnread = (dataDirectory: string) => {
  let unread = 0;
  change(dataDirectory, (database) => {
    unread = database.select().from(notification).where(isNull(notification.readAt)).all().length;
  });
  return unread;
};

const bell = (page: Page, unread: number) =>
  page.getByRole('button', { name: unread > 0 ? `Notifications, ${unread} unread` : 'Notifications', exact: true });
const panelOf = (page: Page) => page.getByRole('dialog', { name: 'Notifications' });
const savedEntry = (page: Page, text: string) =>
  panelOf(page).getByRole('list', { name: 'From Fleet' }).locator('> li').filter({ hasText: text });

test('shows what Fleet told, counts what is unread, and forgets what was dismissed', async ({
  page,
  startOwnFleet,
}) => {
  const { address, dataDirectory } = await startOwnFleet(start);
  const unread = countUnread(dataDirectory);
  expect(unread).toBeGreaterThan(2);
  await openPage(page, address);
  await expect(bell(page, unread)).toBeVisible();
  await expectReadableText(page);
  await bell(page, unread).focus();
  await page.keyboard.press('Enter');
  const panel = panelOf(page);
  await expect(panel).toBeVisible();
  const recovery = savedEntry(page, recoveryTitle);
  await expect(recovery).toContainText('Recovery');
  await expect(recovery).toContainText('Down for 4 minutes.');
  await expect(savedEntry(page, 'mallory')).toContainText('Critical');
  await expectNoSidewaysScrolling(page);
  expect(await panel.evaluate((element) => element.getBoundingClientRect().left)).toBeGreaterThanOrEqual(0);
  const body = panel.locator('.ant-drawer-body');
  expect(await body.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  await expectReadableText(page);
  await takeScreenshot(page, 'notification-panel');

  await recovery.getByRole('button', { name: 'Mark as read' }).press('Enter');
  await expect(recovery.getByText('Unread')).toHaveCount(0);
  await recovery.getByRole('button', { name: 'Dismiss' }).press('Enter');
  await expect(recovery).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(bell(page, unread - 1)).toBeFocused();

  await openPage(page, address);
  await bell(page, unread - 1).click();
  await expect(savedEntry(page, 'mallory')).toBeVisible();
  await expect(recovery).toHaveCount(0);
  await panel.getByRole('button', { name: 'Mark all as read' }).click();
  await expect(panel.getByRole('button', { name: 'Mark all as read' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(bell(page, 0)).toBeVisible();

  // It stays in the outbox.
  await openPage(page, `${address}/settings/notifications`);
  await expect(page.getByTestId('messages').getByText(recoveryTitle)).toBeVisible();
});

test('fixes a finding from the panel with the same preview as on the page of the machine', async ({
  page,
  startOwnFleet,
}) => {
  const { address, dataDirectory } = await startOwnFleet(start);
  await openPage(page, address);
  await bell(page, countUnread(dataDirectory)).click();
  const firewall = savedEntry(page, 'granite').getByRole('list', { name: 'Still open' }).getByRole('listitem');
  await expect(firewall.filter({ hasText: 'The firewall' }).getByRole('button', { name: 'Fix it' })).toBeVisible();
  const entry = savedEntry(page, 'mallory');
  await expect(entry.getByText('Stays here while it is open')).toBeVisible();
  await expect(entry.getByRole('button', { name: 'Dismiss' })).toHaveCount(0);
  await entry.getByRole('button', { name: 'Fix it' }).click();
  const preview = page.getByRole('dialog', { name: 'fix it on atlas' });
  await expect(preview).toContainText('Nothing has been changed yet');
  await expect(preview.getByRole('button', { name: 'Make this change' })).toBeDisabled();
  // Only the preview goes, and not the panel behind it.
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();
  await expect(panelOf(page)).toBeVisible();
  await work(dataDirectory, { preview_change: showChanges(['Locks the user mallory'], []) });

  await entry.getByRole('button', { name: 'Fix it' }).click();
  await expect(preview).toContainText('Nothing has been changed yet');
  await work(dataDirectory, { preview_change: showChanges(['Locks the user mallory'], ['The machine undoes it']) });
  await expect(preview).toContainText('Locks the user mallory');
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'notification-panel-fix');
  await preview.getByRole('button', { name: 'Make this change' }).click();
  await expect(page).toHaveURL(/\/jobs\//);
  await expect(panelOf(page)).toBeHidden();
  await work(dataDirectory, { fix_check: done });
  await expect(page.getByText('Done').first()).toBeVisible();
});

test('leads to the finding on the machine, and lets go of the entry once it was accepted', async ({
  page,
  startOwnFleet,
}) => {
  const { address, dataDirectory } = await startOwnFleet(start);
  const unread = countUnread(dataDirectory);
  await openPage(page, address);
  await bell(page, unread).click();
  const entry = savedEntry(page, 'mallory');
  await entry.getByRole('link', { name: 'Open the machine' }).click();
  await expect(panelOf(page)).toBeHidden();
  await expect(page).toHaveURL(/\/machines\/.*tab=checks/);
  const finding = page
    .getByRole('list', { name: 'Not as expected' })
    .getByRole('listitem')
    .filter({ hasText: 'mallory' })
    .last();
  await finding.getByRole('button', { name: 'This is expected' }).click();
  await page.getByLabel('Why is it expected?').fill('I added mallory for the backup');
  await page.getByRole('dialog').getByRole('button', { name: 'This is expected' }).click();
  await expect(page.getByText('Saved as expected')).toBeVisible();

  await bell(page, unread).click();
  await expect(panelOf(page).getByRole('list', { name: 'This session' })).toContainText('Saved as expected');
  await expect(entry).toContainText('None of this is open any longer');
  // The page below is the one that the link opens.
  await entry.getByRole('link', { name: 'Open the machine' }).click();
  await expect(panelOf(page)).toBeHidden();
  await bell(page, unread).click();
  await entry.getByRole('button', { name: 'Dismiss' }).click();
  await expect(entry).toHaveCount(0);
});

test('keeps an error on the screen for 10 seconds, and then in the panel until a reload', async ({
  page,
  startOwnFleet,
}) => {
  const { address, dataDirectory } = await startOwnFleet(start);
  const unread = countUnread(dataDirectory);
  await openPage(page, address);
  await bell(page, unread).click();
  await expect(savedEntry(page, recoveryTitle)).toBeVisible();
  change(dataDirectory, (database) => database.delete(notification).where(eq(notification.title, recoveryTitle)).run());
  await savedEntry(page, recoveryTitle).getByRole('button', { name: 'Dismiss' }).click();
  const problem = 'This notification no longer exists';
  const toast = page.locator('.ant-message').getByText(problem);
  await expect(toast).toBeVisible();
  const shownAt = Date.now();
  const session = panelOf(page).getByRole('list', { name: 'This session' }).locator('> li');
  await expect(session).toHaveCount(1);
  await expect(session).toContainText('Error');
  await expect(session).toContainText(problem);
  await page.keyboard.press('Escape');
  // The deleted one is gone and the error has come.
  await expect(bell(page, unread)).toBeVisible();
  await page.waitForTimeout(9000 - (Date.now() - shownAt));
  await expect(toast).toBeVisible();
  await expect(toast).toBeHidden({ timeout: 5000 });
  // Less the moment between the message and the look at it.
  expect(Date.now() - shownAt).toBeGreaterThan(9800);

  await bell(page, unread).click();
  await session.getByRole('button', { name: 'Mark as read' }).click();
  await expect(session.getByText('Unread')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(bell(page, unread - 1)).toBeVisible();
  await openPage(page, address);
  await bell(page, unread - 1).click();
  await expect(savedEntry(page, 'mallory')).toBeVisible();
  await expect(session).toHaveCount(0);
});
