import { expect, test, type Page } from '@playwright/test';

const isPhone = (projectName: string) => projectName.startsWith('phone');
const isDark = (projectName: string) => projectName.endsWith('dark');

/** Collects what the browser complains about, such as a page that differs from what the server sent. */
function collectProblems(page: Page): string[] {
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text());
  });
  return problems;
}

/** How light a color is, from 0 to 255. */
const brightness = (color: string) => {
  const parts = (color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
  return parts.reduce((sum, part) => sum + part, 0) / parts.length;
};

test('shows the machines, as a table on a computer and as cards on a phone', async ({ page }, { project }) => {
  const problems = collectProblems(page);
  await page.goto('/');
  const table = page.locator('.ant-table');
  const cards = page.getByRole('list', { name: 'Machines' });
  const shown = isPhone(project.name) ? cards : table;
  const hidden = isPhone(project.name) ? table : cards;

  await expect(shown).toBeVisible();
  await expect(hidden).toBeHidden();
  for (const text of ['atlas', 'mgt01.nyc', 'Central', 'copper', 'app01.nyc', 'Waiting for IP', 'No name yet']) {
    await expect(shown.getByText(text).first()).toBeVisible();
  }
  await expect(shown.getByText('3.8 GB')).toBeVisible();
  await expect(shown.getByText('Unknown').first()).toBeVisible();
  expect(problems).toEqual([]);
});

test('follows the color scheme of the system', async ({ page }, { project }) => {
  await page.goto('/');
  const colors = await page.evaluate(() => {
    const { backgroundColor, color } = getComputedStyle(document.body);
    return { backgroundColor, color };
  });
  const [darker, lighter] = isDark(project.name)
    ? [colors.backgroundColor, colors.color]
    : [colors.color, colors.backgroundColor];
  expect(brightness(darker)).toBeLessThan(90);
  expect(brightness(lighter)).toBeGreaterThan(160);

  await page.emulateMedia({ colorScheme: isDark(project.name) ? 'light' : 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-color-scheme', isDark(project.name) ? 'light' : 'dark');
});

test('does not scroll sideways', async ({ page }) => {
  await page.goto('/');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test('gives Tailwind the last word over Ant Design', async ({ page }) => {
  await page.goto('/');
  const layers = await page.evaluate(() => {
    const names = [...document.styleSheets].flatMap((sheet) =>
      [...sheet.cssRules].flatMap((rule) => {
        if (rule instanceof CSSLayerStatementRule) return [...rule.nameList];
        return rule instanceof CSSLayerBlockRule ? [rule.name] : [];
      }),
    );
    return [...new Set(names)].filter((name) => ['theme', 'base', 'antd', 'components', 'utilities'].includes(name));
  });
  expect(layers).toEqual(['theme', 'base', 'antd', 'components', 'utilities']);
});

test.describe('without scripts', () => {
  test.use({ javaScriptEnabled: false });

  // What the server sends has to look right by itself. Otherwise the page flashes while the scripts load.
  test('the page has its content and its styles', async ({ page }, { project }) => {
    await page.goto('/');
    const card = isPhone(project.name) ? page.locator('li .ant-card').first() : page.locator('.ant-pro-card').first();
    await expect(card).toBeVisible();
    await expect(card).toHaveCSS('border-top-left-radius', '8px');
    await expect(page.getByText('atlas').locator('visible=true').first()).toBeVisible();
    if (isPhone(project.name)) {
      await expect(page.locator('.ant-pro-sider')).toBeHidden();
    }
  });
});

test('answers a page that does not exist', async ({ page }) => {
  const response = await page.goto('/there-is-no-such-page');
  expect(response?.status()).toBe(404);
  await expect(page.getByText('There is no such page')).toBeVisible();
});
