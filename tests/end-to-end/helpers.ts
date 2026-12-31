import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test as base, type Page } from '@playwright/test';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { migrateDatabase } from '../../src/server/database/migrate';
import { seedDatabase } from '../../src/server/seed/seedDatabase';
import { backupDirectoryIn, databaseFileIn } from '../../src/server/settings';
import { writeExampleLookups } from '../locationDatabase';
import { ownerLogin, startFleet, type RunningFleet } from '../startFleet';

export const isPhone = (projectName: string) => projectName.startsWith('phone');
export const isDark = (projectName: string) => projectName.endsWith('dark');

/** Saves a picture of the whole page when `SCREENSHOT_DIRECTORY` is set, for looking at the layout by eye. */
export async function takeScreenshot(page: Page, name: string) {
  const directory = process.env.SCREENSHOT_DIRECTORY;
  if (!directory) return;
  const project = base.info().project.name.replace(', ', '-');
  // Popups and drawers are drawn with an animation.
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(directory, `${name}-${project}.png`), fullPage: true });
}

/**
 * Opens a page and waits until its scripts have run. The server sends finished buttons, and a click on one before that
 * is lost.
 */
export const openPage = (page: Page, address: string) => page.goto(address, { waitUntil: 'networkidle' });

/**
 * Picks an entry of an open list. A list takes no clicks while it opens. Playwright then scrolls the page to try again, and
 * the list jumps to the other side of its field between the press and the release of the button.
 */
export async function pick(page: Page, entry: string) {
  const list = page.locator('.ant-select-dropdown').filter({ has: page.getByTitle(entry, { exact: true }) });
  await expect(list).toBeVisible();
  await expect(list).not.toHaveClass(/ant-slide/);
  await list.getByTitle(entry, { exact: true }).click();
}

const mostSwipes = 5;
const movesOfSwipe = 10;

/**
 * Opens a tab, and swipes to it first when the row is too long for a phone. A click of Playwright would scroll the row itself, which
 * no finger does, and the tabs before that place could not be reached any more.
 */
export async function openTab(page: Page, name: string) {
  const row = page.getByRole('tablist');
  const tab = row.getByRole('tab', { name, exact: true });
  const session = await page.context().newCDPSession(page);
  await row.scrollIntoViewIfNeeded();
  for (let swipe = 0; ; swipe += 1) {
    const [rowBox, tabBox] = await Promise.all([row.boundingBox(), tab.boundingBox()]);
    if (!rowBox || !tabBox) throw new Error(`There is no tab ${name}`);
    const isBefore = tabBox.x < rowBox.x;
    if (!isBefore && tabBox.x + tabBox.width <= rowBox.x + rowBox.width) break;
    if (swipe === mostSwipes) throw new Error(`Swiping does not bring the tab ${name} into view`);
    const y = rowBox.y + rowBox.height / 2;
    const [from, to] = isBefore ? [0.2, 0.8] : [0.8, 0.2];
    const touch = (type: 'touchStart' | 'touchMove', part: number) =>
      session.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: [{ x: rowBox.x + rowBox.width * (from + (to - from) * part), y }],
      });
    await touch('touchStart', 0);
    for (let move = 1; move <= movesOfSwipe; move += 1) await touch('touchMove', move / movesOfSwipe);
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    // The row rolls on for a moment.
    await page.waitForTimeout(500);
  }
  await session.detach();
  await tab.click();
}

export async function expectNoSidewaysScrolling(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

/** Nothing sticks out of the cards, which the page itself does not notice. */
export async function expectCardsToHoldTheirContent(page: Page) {
  const tooWide = await page
    .locator('.ant-card-body')
    .evaluateAll((bodies) =>
      bodies.filter((body) => body.scrollWidth > body.clientWidth).map((body) => body.textContent.slice(0, 80)),
    );
  expect(tooWide).toEqual([]);
}

/** From WCAG 2, level AA, for text of an ordinary size. */
const lowestContrast = 4.5;

/** Every visible text can be read: its color differs enough from what is behind it. */
export async function expectReadableText(page: Page) {
  // Colors change with an animation when a tab opens.
  await page.waitForTimeout(500);
  const faint = await page.evaluate((lowest) => {
    const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    if (!canvas) throw new Error('This browser cannot draw');
    /** The browser itself puts one color over the other, so every way to write one works. */
    const paint = (colors: string[]) => {
      canvas.clearRect(0, 0, 1, 1);
      for (const color of colors) {
        canvas.fillStyle = color;
        canvas.fillRect(0, 0, 1, 1);
      }
      return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };
    const luminance = (color: number[]) => {
      const [red = 0, green = 0, blue = 0] = color.map((part) =>
        part <= 10 ? part / 255 / 12.92 : ((part / 255 + 0.055) / 1.055) ** 2.4,
      );
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    };
    const found = new Set<string>();
    const texts: { element: Element | null; text: string | undefined; color?: string }[] = [
      ...document.querySelectorAll<HTMLInputElement>('input:placeholder-shown, textarea:placeholder-shown'),
    ].map((element) => ({
      element,
      text: element.placeholder,
      color: getComputedStyle(element, '::placeholder').color,
    }));
    const nodes = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (nodes.nextNode()) {
      texts.push({ element: nodes.currentNode.parentElement, text: nodes.currentNode.textContent?.trim() });
    }
    for (const { element, text, color } of texts) {
      if (!text || !element?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      if (element.closest('.sr-only, script, style, :disabled, [aria-disabled="true"]')) continue;
      const behind: string[] = [];
      for (let one: Element | null = element; one; one = one.parentElement) {
        behind.unshift(getComputedStyle(one).backgroundColor);
      }
      const background = ['white', ...behind];
      const [light = 0, dark = 0] = [
        paint(background),
        paint([...background, color ?? getComputedStyle(element).color]),
      ]
        .map(luminance)
        .toSorted((first, second) => second - first);
      const contrast = (light + 0.05) / (dark + 0.05);
      if (contrast < lowest) found.add(`${contrast.toFixed(1)} ${text.slice(0, 40)}`);
    }
    return [...found];
  }, lowestContrast);
  expect(faint).toEqual([]);
}

interface Fixtures {
  /** Fails the test when the browser complains, such as about a page that differs from what the server sent. */
  noProblems: undefined;
  /** Starts a Fleet of its own for this test, with only the first roles and locations. */
  startOwnFleet: (options?: {
    prepare?: (database: Database) => void;
    installer?: boolean;
    environment?: Record<string, string>;
  }) => Promise<RunningFleet>;
}

/** A database with the first roles and locations, as Fleet makes it at its first start. */
export async function prepareDatabase(dataDirectory: string, prepare?: (database: Database) => void) {
  const database = openDatabase(databaseFileIn(dataDirectory));
  await migrateDatabase(database, {
    migrationsDirectory: 'drizzle',
    backupDirectory: backupDirectoryIn(dataDirectory),
  });
  seedDatabase(database, 'data');
  prepare?.(database);
  database.$client.close();
}

export const test = base.extend<Fixtures>({
  noProblems: [
    async ({ page }, provide) => {
      const problems: string[] = [];
      page.on('pageerror', (error) => problems.push(error.message));
      page.on('console', (message) => {
        // The browser writes this about a page that is missing on purpose.
        if (message.type() === 'error' && !message.text().includes('status of 404')) problems.push(message.text());
      });
      await provide(undefined);
      expect(problems).toEqual([]);
    },
    { auto: true },
  ],
  startOwnFleet: async ({ page }, provide, testInfo) => {
    const directory = mkdtempSync(join(tmpdir(), 'fleet-browser-'));
    const running: RunningFleet[] = [];
    await provide(async ({ prepare, installer, environment } = {}) => {
      const dataDirectory = join(directory, 'data');
      await prepareDatabase(dataDirectory, prepare);
      writeExampleLookups(dataDirectory);
      const fleet = await startFleet({
        NODE_ENV: 'test',
        FLEET_DEVELOPMENT_LOGIN: ownerLogin,
        FLEET_DATA_DIRECTORY: dataDirectory,
        ...(installer && installerSettings(directory)),
        ...environment,
      });
      running.push(fleet);
      return fleet;
    });
    // Playwright writes the text of the page only after this, when the page is empty.
    if (testInfo.status !== testInfo.expectedStatus) {
      writeFileSync(testInfo.outputPath('page.yaml'), await page.ariaSnapshot());
    }
    // An open page would still ask, and complain that nobody answers.
    await page.goto('about:blank');
    await Promise.all(running.map((fleet) => fleet.stop()));
    rmSync(directory, { recursive: true });
  },
});

export { expect } from '@playwright/test';

/** What the installer hands to the app on a real central machine. */
function installerSettings(directory: string): Record<string, string> {
  const auditDirectory = join(directory, 'audit');
  mkdirSync(auditDirectory);
  const audit = JSON.parse(readFileSync('tests/recorded/fleetAudit/ubuntu-24.04.json', 'utf8')) as object;
  writeFileSync(
    join(auditDirectory, 'latest.json'),
    JSON.stringify({ ...audit, generated_at: new Date().toISOString() }),
  );
  return {
    FLEET_CENTRAL_NAME: 'atlas',
    FLEET_CENTRAL_LOCATION: 'nyc',
    FLEET_BASE_DOMAIN: 'example.dev',
    FLEET_ADMIN_USER: 'alex',
    FLEET_ADMIN_SSH_KEYS: '["ssh-ed25519 AAAAexample alex"]',
    FLEET_SECRET_KEY: 'a1'.repeat(32),
    FLEET_AUDIT_DIRECTORY: auditDirectory,
  };
}
