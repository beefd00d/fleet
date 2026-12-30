import type { Page } from '@playwright/test';
import { expect, isPhone, openPage, test } from './helpers';

/** Slow enough to have pictures between the first one and the end of the scripts. */
const slowerProcessor = 4;

/** Pixels at the ends of the line under the open tab, whose width antd rounds. A phone draws several for each. */
const edgePixels = 8;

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

/** A phone has a menu button instead of the menu, cards instead of the table, and not every tab fits. */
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
  // Without the tabs: a script scrolls to the open one, and the server cannot know how wide they are.
  disks: [...menuOfPhone, ...watchedOnComputer.disks.filter((selector) => !/sider|tabs-tab/.test(selector))],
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

/** Counts the pixels that look different to the eye, and leaves out the edge of a line that is half a pixel longer. */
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

for (const name of pageNames) {
  test(`does not change the ${name} page while its scripts start`, async ({ page }, { project }) => {
    const address = await findAddress(page, name);
    await openPage(page, address);
    const watched = (isPhone(project.name) ? watchedOnPhone : watchedOnComputer)[name];
    await page.addInitScript(watchLoading, watched);
    const session = await page.context().newCDPSession(page);
    await session.send('Emulation.setCPUThrottlingRate', { rate: slowerProcessor });
    await page.reload({ waitUntil: 'networkidle' });
    // The scripts are done when React has taken over an element. Then colors and widths may still be moving.
    await page.waitForFunction(() =>
      Object.keys(document.querySelector('.ant-pro-layout') ?? {}).some((key) => key.startsWith('__react')),
    );
    await page.waitForTimeout(1000);

    const { looks, removedStyles } = await page.evaluate(() => (window as unknown as { watch: Watch }).watch);
    // A phone has no menu at the side, and its styles go with it.
    if (!isPhone(project.name)) expect(removedStyles).toEqual([]);
    for (const selector of watched) {
      expect(looks[selector], selector).toHaveLength(1);
      expect(looks[selector]?.[0], selector).not.toContain('missing');
    }
  });

  test(`shows the ${name} page without scripts as with them`, async ({ page, browser }, { project }) => {
    test.skip(isPhone(project.name) && name === 'disks', 'On a phone a script scrolls to the open tab');
    const address = await findAddress(page, name);
    await openPage(page, address);
    await page.waitForTimeout(500);
    const withScripts = await page.screenshot({ animations: 'disabled' });

    const { baseURL, viewport, colorScheme, deviceScaleFactor, isMobile, hasTouch, userAgent } = project.use;
    const context = await browser.newContext({
      baseURL,
      viewport,
      colorScheme,
      deviceScaleFactor,
      isMobile,
      hasTouch,
      userAgent,
      javaScriptEnabled: false,
    });
    // The server learns the colors from the cookie, which a script has set.
    await context.addCookies(await page.context().cookies());
    const pageWithoutScripts = await context.newPage();
    await openPage(pageWithoutScripts, address);
    const withoutScripts = await pageWithoutScripts.screenshot({ animations: 'disabled' });
    await context.close();
    expect(await countDifferentPixels(page, [withScripts, withoutScripts])).toBeLessThanOrEqual(
      edgePixels * (deviceScaleFactor ?? 1) ** 2,
    );
  });
}
