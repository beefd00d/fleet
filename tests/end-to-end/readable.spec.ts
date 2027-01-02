import { expect, expectReadableText, openPage, test } from './helpers';

const paths = [
  '/',
  '/machines/new',
  '/checks',
  '/discovered',
  '/domains',
  '/domains?tab=history',
  '/guides',
  '/services',
  '/guides/locked-out',
  '/guides/log-servers',
  '/updates',
  '/uptime',
  '/settings/general',
  '/machines/fleet-host',
  '/settings/updates',
  '/settings/backups',
  '/settings/integrations',
  '/settings/checks',
  '/settings/health',
  '/settings/benchmarks',
];

for (const path of paths) {
  test(`${path} can be read in light and dark`, async ({ page }) => {
    await openPage(page, path);
    await expectReadableText(page);
  });
}

test('every tab of a machine can be read in light and dark', async ({ page }) => {
  await openPage(page, '/');
  await page.getByRole('link', { name: 'atlas', exact: true }).locator('visible=true').first().click();
  const tabs = page.getByRole('tab');
  await expect(tabs.first()).toBeVisible();
  for (const tab of await tabs.all()) {
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expectReadableText(page);
  }
});
