import { eq } from 'drizzle-orm';
import type { Page } from '@playwright/test';
import type { Database } from '../../src/server/database/connection';
import {
  integrationState,
  job,
  jobStep,
  location,
  machine,
  machineAddress,
  role,
} from '../../src/server/database/schema';
import { addMissingSchedules } from '../../src/server/schedules/schedules';
import { expect, expectNoSidewaysScrolling, isPhone, openPage, pick, takeScreenshot, test } from './helpers';
import { addManyMachines } from './manyMachines';

const secretKey = 'a'.repeat(64);

/** Follows a link, which must not load the whole page again. */
async function follow(page: Page, link: ReturnType<Page['locator']>, address: RegExp) {
  await page.evaluate(() => document.body.setAttribute('data-not-reloaded', ''));
  await link.click();
  await expect(page).toHaveURL(address);
  await expect(page.locator('body[data-not-reloaded]')).toHaveCount(1);
}

test('the note of a skipped task links to the page that it names', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    prepare: (database) => {
      addMissingSchedules(database);
      database
        .insert(integrationState)
        .values({
          integration: 'pulse',
          lastAttemptAt: new Date(),
          problem: 'Pulse is not set up. Connect it in Settings > Integrations <b>& more</b>',
        })
        .run();
    },
  });
  await openPage(page, `${address}/settings/schedules`);
  const card = page.getByTestId('schedule-pulse_read');
  // Nothing in the text is taken for markup.
  await expect(card).toContainText('Pulse is not set up. Connect it in Settings > Integrations <b>& more</b>');
  await expectNoSidewaysScrolling(page);
  await follow(page, card.getByRole('link', { name: 'Settings > Integrations' }), /\/settings\/integrations$/);
  await expect(page.getByTestId('pulse')).toBeVisible();
});

test('an alert of a page links to the page that it names', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet();
  await openPage(page, `${address}/uptime`);
  const alert = page.getByRole('alert').filter({ hasText: 'Register the Fleet host first' });
  await follow(page, alert.getByRole('link', { name: 'Register the Fleet host' }), /\/machines\/fleet-host$/);
});

test('a problem on the page of a machine links to the page that it names', async ({ page, startOwnFleet }) => {
  let id = '';
  const { address } = await startOwnFleet({
    environment: { FLEET_SECRET_KEY: secretKey },
    prepare: (database) => {
      addManyMachines(database, 1);
      id = database.update(machine).set({ manageLevel: 'manage' }).returning().get().id;
    },
  });
  await openPage(page, `${address}/machines/${id}?tab=usage`);
  const usage = page.getByRole('tabpanel');
  await expect(usage.getByText('Pulse is not connected to Fleet yet')).toBeVisible();
  await follow(page, usage.getByRole('link', { name: 'Settings > Integrations' }), /\/settings\/integrations$/);
});

test('a job links to the tabs of its machine, and never to a page of Pulse', async ({ page, startOwnFleet }) => {
  let jobId = '';
  let machineId = '';
  const { address } = await startOwnFleet({
    prepare: (database) => {
      addManyMachines(database, 1);
      machineId = database.select().from(machine).all()[0]?.id ?? '';
      const at = new Date();
      jobId = database
        .insert(job)
        .values({ type: 'install_pulse_agent', machineId, status: 'failed', startedAt: at, finishedAt: at })
        .returning()
        .get().id;
      database
        .insert(jobStep)
        .values({
          jobId,
          order: 0,
          key: 'pulse',
          status: 'failed',
          error: 'Fleet has no working login on this machine. Run its setup again from the Jobs tab',
          output:
            "The new token could not be removed from Pulse. Remove it there, under Settings > API Tokens\nDone. The results are on the machine's Benchmarks tab\n",
          startedAt: at,
          finishedAt: at,
        })
        .run();
    },
  });
  await openPage(page, `${address}/jobs/${jobId}`);
  const output = page.locator('pre');
  await expect(output).toContainText('under Settings > API Tokens');
  await expect(output.getByRole('link')).toHaveCount(1);
  await expect(page.getByRole('link', { name: /API Tokens|^Settings/ })).toHaveCount(0);
  await takeScreenshot(page, 'page-links-job');
  await follow(
    page,
    output.getByRole('link', { name: 'Benchmarks', exact: true }),
    new RegExp(`/machines/${machineId}\\?tab=benchmarks$`),
  );
  await page.goBack();

  // The note is in the label that opens and closes the step. Its link does not do that.
  await expect(output).toBeVisible();
  await page.evaluate(() =>
    document.addEventListener('click', (event) => event.preventDefault(), { capture: true, once: true }),
  );
  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  await expect(output).toBeVisible();
  // The rest of the note still does.
  const note = page.getByText('Fleet has no working login on this machine');
  await note.click({ position: { x: 5, y: 5 } });
  await expect(output).toBeHidden();
  await note.click({ position: { x: 5, y: 5 } });
  await expect(output).toBeVisible();
  await follow(
    page,
    page.getByRole('link', { name: 'Jobs', exact: true }),
    new RegExp(`/machines/${machineId}\\?tab=jobs$`),
  );
});

test('a guide links to the pages of Settings, and not to those of Tailscale or Pulse', async ({ page }) => {
  await openPage(page, '/guides/truenas');
  await expect(page.getByText('Settings > Keys')).toBeVisible();
  await expect(page.getByRole('link', { name: /Settings > (Keys|Infrastructure)/ })).toHaveCount(0);
  const link = page.getByRole('link', { name: 'Settings > Integrations' }).first();
  await follow(page, link, /\/settings\/integrations$/);
});

function addMachineAtHome(database: Database): string {
  const primaryRoleId = database.select().from(role).where(eq(role.code, 'app')).get()?.id ?? null;
  const place = database.update(location).set({ inUse: true }).where(eq(location.unlocode, 'US NYC')).returning().get();
  const { id } = database
    .insert(machine)
    .values({
      name: 'copper',
      kind: 'dedicated',
      hosting: 'home',
      lifecycle: 'draft',
      primaryRoleId,
      locationId: place.id,
      identifier: 'app01.nyc',
      sequence: 1,
    })
    .returning()
    .get();
  database
    .insert(machineAddress)
    .values({
      machineId: id,
      address: '192.168.1.5',
      family: 'ipv4',
      scope: 'lan',
      source: 'entered',
      isPrimary: true,
      firstSeenAt: new Date(),
    })
    .run();
  return id;
}

test('a message links too, and its dialog does not stay in front of the tab', async ({ page, startOwnFleet }, {
  project,
}) => {
  let id = '';
  const { address } = await startOwnFleet({ prepare: (database) => void (id = addMachineAtHome(database)) });
  await openPage(page, `${address}/machines/${id}`);
  await page.getByRole('button', { name: 'Edit Hosting' }).click();
  const drawer = page.getByRole('dialog', { name: 'This machine is not at home' });
  const place = drawer.getByRole('combobox', { name: 'Where is it?' });
  await place.click();
  await place.fill('Lond');
  await pick(page, 'London, LND, GB (lon)');
  await drawer.getByRole('button', { name: 'Review changes' }).click();
  await page.getByRole('dialog', { name: 'Change copper?' }).getByRole('button', { name: 'Save' }).click();
  const message = page.locator('.ant-message').getByText('First add its public address');
  await expect(message).toBeVisible();
  if (isPhone(project.name)) await expectNoSidewaysScrolling(page);
  await follow(page, message.getByRole('link', { name: 'Addresses' }), /\?tab=addresses$/);
  await expect(drawer).toBeHidden();
  await expect(page.getByRole('tab', { name: 'Addresses' })).toHaveAttribute('aria-selected', 'true');

  // Also later, from the panel of notifications and from another tab.
  await page.getByRole('tab', { name: 'Overview' }).click();
  await expect(page).toHaveURL(/\?tab=overview$/);
  await page.getByRole('button', { name: /^Notifications/ }).click();
  const entry = page.getByRole('list', { name: 'This session' }).getByText('First add its public address');
  await follow(page, entry.getByRole('link', { name: 'Addresses' }), /\?tab=addresses$/);
  await expect(page.getByRole('dialog', { name: 'Notifications' })).toBeHidden();
});
