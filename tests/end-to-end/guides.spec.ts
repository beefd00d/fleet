import { readFileSync } from 'node:fs';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  isPhone,
  openPage,
  takeScreenshot,
  test,
} from './helpers';

test('the guides can be searched, read and downloaded', async ({ page }) => {
  await openPage(page, '/guides');
  const list = page.getByRole('list', { name: 'Guides' });
  await expect(list.getByRole('link', { name: 'Locked out' })).toBeVisible();
  await takeScreenshot(page, 'guides');

  await page.getByRole('searchbox', { name: 'Search the guides' }).fill('fleet-restore-ssh rescue');
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await page.getByRole('searchbox', { name: 'Search the guides' }).fill('nosuchword');
  await expect(page.getByText('No guide has all of these words')).toBeVisible();
  await page.getByRole('searchbox', { name: 'Search the guides' }).clear();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download all guides' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('fleet-guides.md');
  expect(readFileSync(await download.path(), 'utf8')).toContain('# Locked out\n');

  await list.getByRole('link', { name: 'Locked out' }).click();
  await expect(page.getByText('Not tested yet. Nobody has followed this guide so far.')).toBeVisible();
  await expect(page.getByText("In the provider's console").first()).toBeVisible();
  await expect(page.getByText('sudo fleet-restore-ssh', { exact: true }).first()).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'guide');
});

test('a tested guide says with what it was tested, and what was left out', async ({ page }) => {
  await openPage(page, '/guides/installing-fleet');
  await expect(page.getByText(/^Tested \d{4}-\d\d-\d\d with .*Ubuntu.*\. .*not tested\.$/)).toBeVisible();
  await expect(page.getByText('Not tested yet')).toBeHidden();
});

test('a guide for something that Fleet leaves out says why', async ({ page }) => {
  await openPage(page, '/guides/proxmox-guests');
  await expect(page.getByRole('alert').getByText('Not available')).toBeVisible();
  await expect(page.getByText('Not tested yet')).toBeHidden();
});

test('a link opens the guide over the page at its heading, and what was typed stays', async ({ page }) => {
  await openPage(page, '/settings/integrations');
  const clientId = page.getByLabel('Client ID');
  await clientId.fill('typed-before');
  await page.getByRole('button', { name: 'How to create the client' }).click();
  const guide = page.getByRole('dialog', { name: 'Getting started' });
  await expect(guide.getByRole('heading', { name: 'Tailscale' })).toBeInViewport();
  await expect(guide.getByRole('heading', { name: 'Fleet host' })).not.toBeInViewport();
  await takeScreenshot(page, 'guide-drawer');

  await guide.getByRole('button', { name: 'Adding a new VPS' }).click();
  const next = page.getByRole('dialog', { name: 'Adding a new VPS' });
  await expect(next.getByText('Your part:')).toBeInViewport();
  await next.getByRole('button', { name: 'Close' }).click();
  await expect(next).toBeHidden();
  await expect(clientId).toHaveValue('typed-before');
});

test('a link brings a heading near the end of a guide to the top', async ({ page }) => {
  const largestDistanceFromTop = 150;
  await openPage(page, '/settings/integrations');
  await page.getByRole('button', { name: 'How to create the key' }).first().click();
  const heading = page.getByRole('dialog', { name: 'Getting started' }).getByRole('heading', { name: 'Porkbun' });
  await expect(heading).toBeInViewport();
  await expect.poll(async () => (await heading.boundingBox())?.y).toBeLessThan(largestDistanceFromTop);
});

test('the menu leads to the guides', async ({ page }, { project }) => {
  await openPage(page, '/');
  if (isPhone(project.name)) await page.getByRole('button', { name: 'Open the menu' }).click();
  await page.getByRole('link', { name: 'Guides' }).click();
  await expect(page).toHaveURL(/\/guides$/);
});

test('there is no page for an unknown guide', async ({ page }) => {
  await openPage(page, '/guides/nothing');
  await expect(page.getByText('There is no such page')).toBeVisible();
});
