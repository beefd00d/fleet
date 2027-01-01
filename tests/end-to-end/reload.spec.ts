import type { BrowserContext, Page, TestInfo } from '@playwright/test';
import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { location, machine, role } from '../../src/server/database/schema';
import { expect, isPhone, openPage, takeScreenshot, test } from './helpers';

/** Slow enough to have pictures between the first one and the end of the scripts. */
const slowerProcessor = 4;

/** What must not change while the scripts of a page start, by the page that shows it. */
const watchedOnComputer = {
  dashboard: ['.ant-pro-sider', '.ant-menu', '.ant-menu-item', '.ant-statistic', '.ant-statistic-content', 'th'],
  machine: [
    '.ant-pro-sider',
    '.ant-menu',
    '.ant-card',
    '.ant-tabs-nav',
    '.ant-tabs-tab-btn',
    '.ant-page-header-heading',
    'button[aria-label="Edit Purpose"]',
    'button[aria-label="Edit Notes"]',
  ],
  disks: [
    '.ant-pro-sider',
    '.ant-card',
    '.ant-tabs-nav',
    '.ant-tabs-tab-active .ant-tabs-tab-btn',
    'section[aria-label="Disks"]',
    'section[aria-label="Disks"] li',
    'section[aria-label="Disks"] li li:nth-child(3)',
    '.ant-progress',
    '.ant-progress [class*="-track"]',
  ],
  settings: ['.ant-pro-sider', '.ant-menu', '.ant-menu-item', '.ant-menu-submenu-title', '.ant-card'],
} satisfies Record<string, string[]>;

/** A phone has a menu button instead of the menu, and cards instead of the table. */
const menuOfPhone = ['.ant-pro-global-header', 'button[aria-label="Open the menu"]', '.ant-pro-global-header a'];
const watchedOnPhone = {
  dashboard: [...menuOfPhone, '.ant-statistic', '.ant-statistic-content', '[aria-label="Machines"] .ant-card'],
  machine: [
    ...menuOfPhone,
    '.ant-card',
    '.ant-tabs-nav',
    '.ant-tabs-tab-btn',
    '.ant-page-header-heading',
    'button[aria-label="Edit Purpose"]',
    'button[aria-label="Edit Notes"]',
  ],
  disks: [...menuOfPhone, ...watchedOnComputer.disks.filter((selector) => !selector.includes('sider'))],
  settings: [...menuOfPhone, '.ant-card'],
} satisfies typeof watchedOnComputer;

const pageNames = ['dashboard', 'machine', 'disks', 'settings'] as const satisfies (keyof typeof watchedOnComputer)[];

async function findAddress(page: Page, name: (typeof pageNames)[number]) {
  if (name === 'dashboard') return '/';
  if (name === 'settings') return '/settings/updates';
  await openPage(page, '/');
  const link = page.getByRole('link', { name: 'atlas' }).locator('visible=true');
  const address = await link.getAttribute('href');
  if (!address) throw new Error('The sample data has no machine atlas');
  return name === 'disks' ? `${address}?tab=disks` : address;
}

interface Watch {
  /** Every look that an element had in a picture, without repeats. */
  looks: Record<string, string[]>;
  removedStyles: string[];
}

/** Runs in the page before everything else and looks at each picture that the browser is about to paint. */
function watchLoading(selectors: string[]) {
  const watch: Watch = { looks: {}, removedStyles: [] };
  Object.assign(window, { watch });
  const properties = ['border-color', 'border-width', 'background-color', 'box-shadow', 'color', 'font-size'];
  const lookOf = (element: Element, pseudoElement?: string) => {
    const style = getComputedStyle(element, pseudoElement);
    return properties.map((property) => `${property}: ${style.getPropertyValue(property)}`).join('; ');
  };
  const look = () => {
    // Before that the page may still be arriving.
    if (document.readyState !== 'loading') {
      for (const selector of selectors) {
        const element = document.querySelector(selector);
        const { x, y, width, height } = element?.getBoundingClientRect() ?? new DOMRect();
        const parts = element
          ? [lookOf(element), lookOf(element, '::before'), lookOf(element, '::after')]
          : ['missing'];
        const seen = [`${x} ${y} ${width} ${height}`, ...parts].join('\n');
        const looks = (watch.looks[selector] ??= []);
        if (looks.at(-1) !== seen) looks.push(seen);
      }
    }
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
  new MutationObserver((changes) => {
    for (const { removedNodes } of changes) {
      for (const node of removedNodes) {
        if (node instanceof HTMLStyleElement && node.dataset.cssHash) {
          watch.removedStyles.push(node.textContent.slice(0, 80));
        }
      }
    }
  }).observe(document, { childList: true, subtree: true });
}

/** Counts the pixels that look different to the eye. */
const countDifferentPixels = (page: Page, pictures: Buffer[]) =>
  page.evaluate(
    async ({ encoded, visibleDifference }) => {
      const [first, second] = await Promise.all(
        encoded.map(async (picture) => {
          const bytes = Uint8Array.from(atob(picture), (character) => character.charCodeAt(0));
          const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
          const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
          if (!context) throw new Error('This browser cannot draw');
          context.drawImage(bitmap, 0, 0);
          return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
        }),
      );
      if (!first || first.length !== second?.length) return Infinity;
      const different = new Set<number>();
      first.forEach((value, index) => {
        if (Math.abs(value - (second[index] ?? 0)) > visibleDifference) different.add(Math.floor(index / 4));
      });
      return different.size;
    },
    { encoded: pictures.map((picture) => picture.toString('base64')), visibleDifference: 16 },
  );

type Project = TestInfo['project'];

async function expectNoChangeWhileLoading(page: Page, project: Project, address: string, watched: string[]) {
  await openPage(page, address);
  await page.addInitScript(watchLoading, watched);
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setCPUThrottlingRate', { rate: slowerProcessor });
  await page.reload({ waitUntil: 'networkidle' });
  // The scripts are done when React has taken over an element. Then colors and widths may still be moving.
  await page.waitForFunction(() =>
    Object.keys(document.querySelector('.ant-pro-layout') ?? {}).some((key) => key.startsWith('__react')),
  );
  await page.waitForTimeout(1000);
  await session.detach();

  const { looks, removedStyles } = await page.evaluate(() => (window as unknown as { watch: Watch }).watch);
  // A phone has no menu at the side, and its styles go with it.
  if (!isPhone(project.name)) expect(removedStyles).toEqual([]);
  for (const selector of watched) {
    expect(looks[selector], selector).toHaveLength(1);
    expect(looks[selector]?.[0], selector).not.toContain('missing');
  }
}

/** Drawn by a script when the end of a table is below the window, and the server does not know how high the window is. */
const withoutStickyScrollbar = '.ant-table-sticky-scroll { visibility: hidden !important; }';

async function expectSameWithoutScripts(
  page: Page,
  project: Project,
  address: string,
  prepare?: (context: BrowserContext) => Promise<unknown>,
) {
  await openPage(page, address);
  await page.waitForTimeout(500);
  const withScripts = await page.screenshot({ animations: 'disabled', style: withoutStickyScrollbar });

  const { baseURL, colorScheme, deviceScaleFactor, isMobile, hasTouch, userAgent } = project.use;
  const context = await page.context().browser()?.newContext({
    baseURL,
    viewport: page.viewportSize(),
    colorScheme,
    deviceScaleFactor,
    isMobile,
    hasTouch,
    userAgent,
    javaScriptEnabled: false,
  });
  if (!context) throw new Error('The browser is gone');
  await prepare?.(context);
  // The server learns the colors from the cookie, which a script has set.
  await context.addCookies(await page.context().cookies());
  const pageWithoutScripts = await context.newPage();
  await openPage(pageWithoutScripts, address);
  const withoutScripts = await pageWithoutScripts.screenshot({ animations: 'disabled', style: withoutStickyScrollbar });
  await context.close();
  expect(await countDifferentPixels(page, [withScripts, withoutScripts])).toBe(0);
}

for (const name of pageNames) {
  test(`does not change the ${name} page while its scripts start`, async ({ page }, { project }) => {
    const watched = (isPhone(project.name) ? watchedOnPhone : watchedOnComputer)[name];
    await expectNoChangeWhileLoading(page, project, await findAddress(page, name), watched);
  });

  test(`shows the ${name} page without scripts as with them`, async ({ page }, { project }) => {
    await expectSameWithoutScripts(page, project, await findAddress(page, name));
  });
}

/** Both have a tab that no other machine has, and the node has the most tabs of all. */
const machinesWithManyTabs = [
  { title: 'a Proxmox node', roleCode: 'pve', ownTab: 'Guests' },
  { title: 'a TrueNAS system', roleCode: 'nas', ownTab: 'TrueNAS' },
];
const widthsOfComputer = [1280, 1024];
const widthsOfPhone = [360];
const height = 760;

const addMachineWithRole = (roleCode: string) => (database: Database) => {
  const mainRole = database.select().from(role).where(eq(role.code, roleCode)).get();
  const place = database.select().from(location).where(eq(location.code, 'nyc')).get();
  database
    .insert(machine)
    .values({
      name: 'copper',
      kind: 'dedicated',
      lifecycle: 'active',
      // Otherwise it has no tab Schedules.
      manageLevel: 'manage',
      primaryRoleId: mainRole?.id,
      locationId: place?.id,
    })
    .run();
};

/** In the page as it arrives, so that the first picture has the font too. */
const useWideFont = (context: BrowserContext) =>
  context.route('**/machines/**', async (route) => {
    if (route.request().resourceType() !== 'document') return route.continue();
    const response = await route.fetch();
    const style = '<style>* { font-family: "DejaVu Sans" !important; }</style>';
    return route.fulfill({ response, body: (await response.text()).replace('</head>', `${style}</head>`) });
  });

/** Without the font the browser takes another one, and the test would say nothing. */
const hasWideFontInstalled = (page: Page) =>
  page.evaluate(() => {
    const context = new OffscreenCanvas(1, 1).getContext('2d');
    const widthIn = (font: string) => {
      if (!context) throw new Error('This browser cannot draw');
      context.font = `20px ${font}`;
      return context.measureText('Costs and traffic').width;
    };
    return widthIn('"DejaVu Sans", monospace') !== widthIn('monospace');
  });

for (const { title, roleCode, ownTab } of machinesWithManyTabs) {
  for (const hasWideFont of [false, true]) {
    test(`shows every tab of ${title} from the first picture${hasWideFont ? ' in a wide font' : ''}`, async ({
      page,
      startOwnFleet,
    }, { project }) => {
      test.slow();
      const { address } = await startOwnFleet({ prepare: addMachineWithRole(roleCode) });
      await openPage(page, address);
      const link = page.getByRole('link', { name: 'copper', exact: true }).locator('visible=true');
      const lastTab = `${address}${await link.getAttribute('href')}?tab=events`;
      if (hasWideFont) {
        expect(await hasWideFontInstalled(page), 'The font DejaVu Sans is installed').toBe(true);
        await useWideFont(page.context());
      }
      for (const width of isPhone(project.name) ? widthsOfPhone : widthsOfComputer) {
        await page.setViewportSize({ width, height });
        await openPage(page, lastTab);
        const tabs = page.getByRole('tab');
        await expect(page.getByRole('tab', { name: ownTab, exact: true })).toBeVisible();
        for (const tab of await tabs.all()) await expect(tab).toBeInViewport({ ratio: 1 });
        await expect(page.getByRole('tab', { selected: true })).toHaveText('Events');
        await expect(page.locator('.ant-tabs-nav-more')).toBeHidden();
        await takeScreenshot(page, `tabs-${roleCode}-${width}${hasWideFont ? '-wide' : ''}`);

        const everyTab = Array.from(
          { length: await tabs.count() },
          (_, index) => `.ant-tabs-tab:nth-child(${index + 1})`,
        );
        await expectNoChangeWhileLoading(page, project, lastTab, ['.ant-card', '.ant-tabs-nav', ...everyTab]);
        await expectSameWithoutScripts(page, project, lastTab, hasWideFont ? useWideFont : undefined);
      }
    });
  }
}

test('opens the tabs of a machine with the keyboard', async ({ page }) => {
  await openPage(page, await findAddress(page, 'disks'));
  // antd says "Tab 8 of 12" before the name of the one with the focus.
  const tab = (name: string) => page.getByRole('tab').filter({ hasText: name });
  await tab('Disks').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(tab('Addresses')).toBeFocused();
  await expect(tab('Disks')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(tab('Addresses')).toHaveAttribute('aria-selected', 'true');
  await expect(tab('Disks')).toHaveAttribute('aria-selected', 'false');
  await expect(page).toHaveURL(/tab=addresses/);
  await page.keyboard.press('End');
  await expect(tab('Events')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(tab('Overview')).toBeFocused();
});
