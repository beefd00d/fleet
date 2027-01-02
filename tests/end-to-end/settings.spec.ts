import type { Locator, Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { location, machine, role, setting } from '../../src/server/database/schema';
import { addMissingSchedules } from '../../src/server/schedules/schedules';
import { expect, expectNoSidewaysScrolling, openPage, pick, takeScreenshot, test } from './helpers';

function prepare(database: Database) {
  addMissingSchedules(database);
  // It has no summer time, so the times are the same whenever the tests run: an hour before those of winter in Chicago.
  database
    .insert(setting)
    .values({ key: 'timezone', value: { timezone: 'America/Phoenix' } })
    .run();
  const primaryRoleId = database.select().from(role).where(eq(role.code, 'app')).get()?.id;
  const locationId = database.select().from(location).where(eq(location.code, 'nyc')).get()?.id;
  database
    .insert(machine)
    .values({ name: 'atlas', kind: 'vps', lifecycle: 'active', manageLevel: 'manage', primaryRoleId, locationId })
    .run();
}

interface SettingForm {
  /** For a form in a window. */
  open?: () => Promise<void>;
  save: Locator;
  enter: () => Promise<void>;
  /** Back to what is saved. */
  takeBack: () => Promise<void>;
}

const textForm = (within: Page | Locator, button: string, label: string, text: string, saved = ''): SettingForm => {
  const field = within.getByLabel(label, { exact: true });
  return {
    save: within.getByRole('button', { name: button, exact: true }),
    enter: () => field.fill(text),
    takeBack: () => field.fill(saved),
  };
};

const keyForms = (page: Page) => [
  textForm(page.getByTestId('tailscale'), 'Test and save', 'Client ID', 'example'),
  textForm(page.getByTestId('porkbun'), 'Test and save', 'Secret key', 'example'),
  textForm(page.getByTestId('heartbeat'), 'Test and save', 'Ping URL', 'https://example.dev/x'),
  textForm(page.getByTestId('iplocate'), 'Test and save', 'iplocate.io API key', 'example'),
  textForm(page.getByTestId('maxmind'), 'Test and save', 'License key', 'example'),
];

/** Every page of the settings, with its forms. A page without one only starts something. */
const pages: Record<string, (page: Page) => SettingForm[]> = {
  general: (page) => [
    textForm(page.locator('#work-limits'), 'Save', 'Machines at the same time', '8', '4'),
    textForm(page.getByTestId('reserved_names'), 'Save', 'One name per line', 'copper'),
  ],
  updates: () => [],
  backups: () => [],
  integrations: (page) => [
    ...keyForms(page),
    textForm(page.getByTestId('pulse'), 'Save', 'Address for Fleet', 'http://192.0.2.1:7655'),
  ],
  checks: (page) => {
    const choose = async (entry: string) => {
      await page.getByRole('combobox', { name: 'Machine' }).click();
      await pick(page, entry);
    };
    return [
      {
        save: page.getByRole('button', { name: 'Save', exact: true }),
        enter: () => choose('atlas'),
        takeBack: () => choose('None'),
      },
    ];
  },
  schedules: (page) => [
    {
      ...textForm(page.getByRole('dialog'), 'Save', 'At', '09:30', '07:00'),
      open: () => page.getByTestId('schedule-daily_summary').getByRole('button', { name: 'Change' }).click(),
    },
  ],
  notifications: (page) =>
    [
      ['webhook', 'Webhook'],
      ['ntfy', 'ntfy'],
      ['discord', 'Discord'],
    ].map(([name = '', label = '']) =>
      textForm(page.getByTestId(name), 'Save', `Address for ${label}`, 'https://example.dev/x'),
    ),
  health: (page) => [textForm(page, 'Save', 'Disk usage', '70', '85')],
  benchmarks: (page) => [textForm(page, 'Save', 'Traffic limit per run', '4', '10')],
  diagnostics: () => [],
};

/** The only control that saves as soon as it is used: it changes how times are shown and nothing else. */
const savesAtOnce = 'Timezone';
const breadcrumbOf = (page: Page) => page.locator('.ant-breadcrumb');

for (const [name, listForms] of Object.entries(pages)) {
  test(`Settings > ${name} saves only with its button`, async ({ page, startOwnFleet }) => {
    const { address } = await startOwnFleet({
      prepare,
      environment: { FLEET_SECRET_KEY: 'a'.repeat(64) },
    });
    const changes: string[] = [];
    page.on('request', (request) => {
      if (request.method() !== 'GET') changes.push(request.url());
    });
    await openPage(page, `${address}/settings/${name}`);

    const group = breadcrumbOf(page).getByText('Settings', { exact: true });
    await expect(group).toBeVisible();
    await expect(breadcrumbOf(page).getByRole('link')).toHaveCount(0);
    await group.click();
    await expect(page).toHaveURL(`${address}/settings/${name}`);

    const forms = listForms(page);
    const controls = page.locator('main').locator('input, textarea, select, [role="switch"]');
    if (name === 'diagnostics') {
      // Only filters, which save nothing.
      await page.getByRole('switch', { name: 'One row per machine' }).click();
      await expect(page.getByRole('button', { name: 'Save' })).toHaveCount(0);
    } else if (forms.length === 0) {
      await expect(controls).toHaveCount(0);
    }
    // All of this page are in the window of a schedule.
    if (name === 'schedules') await expect(controls).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: savesAtOnce })).toHaveCount(name === 'general' ? 1 : 0);
    for (const { open, save, enter, takeBack } of forms) {
      await open?.();
      await expect(save).toBeDisabled();
      await enter();
      await expect(save).toBeEnabled();
      await takeBack();
      await expect(save).toBeDisabled();
      await enter();
    }
    // Long enough for a request that a control would send by itself.
    await page.waitForTimeout(300);
    expect(changes).toEqual([]);
    await expectNoSidewaysScrolling(page);
    await takeScreenshot(page, `settings-${name}`);
  });
}

test('no page outside a group of the menu has a breadcrumb, so none can lead to a page that is missing', async ({
  page,
}) => {
  await openPage(page, '/');
  const machineAddress = await page
    .getByRole('link', { name: 'atlas', exact: true })
    .locator('visible=true')
    .first()
    .getAttribute('href');
  for (const path of [
    '/machines/new',
    `${machineAddress}`,
    `${machineAddress}/setup`,
    '/domains/point',
    '/guides/locked-out',
  ]) {
    await openPage(page, path);
    await expect(page.locator('.ant-page-header, .ant-pro-page-container').first()).toBeVisible();
    await expect(breadcrumbOf(page)).toHaveCount(0);
  }
});

test('a form follows what is saved elsewhere, and is refused when something was typed before', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet();
  const health = `${address}/settings/health`;
  await openPage(page, health);
  const other = await page.context().newPage();
  await openPage(other, health);
  const fieldOf = (on: Page) => on.getByLabel('Disk usage');
  const saveOf = (on: Page) => on.getByRole('button', { name: 'Save' });

  await fieldOf(page).fill('070');
  await saveOf(page).click();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await expect(fieldOf(page)).toHaveValue('70');
  await expect(saveOf(page)).toBeDisabled();

  const ram = other.getByLabel('RAM usage');
  await ram.fill('80');
  await saveOf(other).click();
  await expect(other.getByText('This was changed after you opened the page')).toBeVisible();
  await expect(ram).toHaveValue('80');
  await ram.fill('95');
  // Nothing is typed any more, so the form shows what the first page saved.
  await expect(fieldOf(other)).toHaveValue('70');
  await expect(saveOf(other)).toBeDisabled();
  await ram.fill('80');
  await saveOf(other).click();
  await expect(other.getByText('Saved', { exact: true })).toBeVisible();
  await other.close();
});

test('a value that is typed while another one is saved stays, also the one from before', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet();
  await openPage(page, `${address}/settings/health`);
  let answer = () => {};
  const isAnswered = new Promise<void>((resolve) => (answer = resolve));
  await page.route('**/*', async (route) => {
    if (route.request().method() === 'POST') await isAnswered;
    await route.continue();
  });
  const disk = page.getByLabel('Disk usage');
  const save = page.getByRole('button', { name: 'Save' });
  await disk.fill('70');
  await save.click();
  await disk.fill('85');
  answer();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await expect(disk).toHaveValue('85');
  await expect(save).toBeEnabled();
  await save.click();
  await expect(save).toBeDisabled();
  await page.reload({ waitUntil: 'networkidle' });
  await expect(disk).toHaveValue('85');
});

test('a choice and a schedule are refused when they were changed on another page', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare });
  const refusal = 'This was changed after you opened the page';
  const other = await page.context().newPage();
  const choose = async (on: Page) => {
    await on.getByRole('combobox', { name: 'Machine' }).click();
    await pick(on, 'atlas');
  };
  const saveOn = (on: Page) => on.getByRole('button', { name: 'Save', exact: true }).click();
  const openSchedule = async (on: Page) => {
    await openPage(on, `${address}/settings/schedules`);
    await on.getByTestId('schedule-daily_summary').getByRole('button', { name: 'Change' }).click();
  };
  const saveSchedule = (on: Page) => on.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
  const at = (on: Page) => on.getByRole('dialog').getByLabel('At', { exact: true });

  await openPage(page, `${address}/settings/checks`);
  await openPage(other, `${address}/settings/checks`);
  await choose(page);
  await choose(other);
  await saveOn(page);
  await expect(page.getByText('Saved. The next check uses this machine')).toBeVisible();
  await saveOn(other);
  await expect(other.getByText(refusal)).toBeVisible();
  // Both chose the same, so nothing is left to save.
  await expect(other.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();

  await openSchedule(page);
  await openSchedule(other);
  await at(page).fill('09:00');
  await saveSchedule(page);
  await expect(page.getByText('Saved. The new schedule is active')).toBeVisible();
  await at(other).fill('10:00');
  await saveSchedule(other);
  await expect(other.getByText(refusal)).toBeVisible();
  await expect(at(other)).toHaveValue('10:00');
  await expect(page.getByTestId('schedule-daily_summary').getByText('Daily, at 09:00')).toBeVisible();
  await other.close();
});

test.describe('without scripts', () => {
  test.use({ javaScriptEnabled: false });

  // Not Schedules, where every button to save is in a window that only scripts open, and not Diagnostics, which has none.
  for (const name of ['general', 'checks', 'notifications', 'health', 'benchmarks']) {
    test(`Save is disabled in what the server sends of Settings > ${name}`, async ({ page }) => {
      await openPage(page, `/settings/${name}`);
      const buttons = await page.getByRole('button', { name: 'Save', exact: true }).all();
      expect(buttons).not.toEqual([]);
      for (const button of buttons) await expect(button).toBeDisabled();
    });
  }
});
