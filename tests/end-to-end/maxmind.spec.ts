import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { writeFileSync } from 'node:fs';
import { addressLookup, location, machine, machineAddress, role } from '../../src/server/database/schema';
import { geoLiteFileIn } from '../../src/server/integrations/geoLite';
import { askedAddresses } from '../fakeIplocate';
import { buildGeoLite, exampleMaxmindKeys, startFakeMaxmind, type FakeMaxmind } from '../fakeMaxmind';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  expectReadableText,
  openPage,
  openTab,
  takeScreenshot,
  test,
} from './helpers';

const { google } = askedAddresses;

let maxmind: FakeMaxmind;
test.beforeEach(async () => {
  maxmind = await startFakeMaxmind();
});
test.afterEach(() => maxmind.stop());

const environment = () => ({ FLEET_MAXMIND_ADDRESS: maxmind.address, FLEET_SECRET_KEY: 'a'.repeat(64) });

async function enterKeys(page: Page, licenseKey: string = exampleMaxmindKeys.licenseKey) {
  const keys = page.getByTestId('maxmind');
  await keys.getByLabel('Account ID').fill(exampleMaxmindKeys.accountId);
  await keys.getByLabel('License key').fill(licenseKey);
  await keys.getByRole('button', { name: 'Test and save' }).click();
}

test('GeoLite2 can be chosen after its keys work, and goes away with them', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ environment: environment() });
  await openPage(page, `${address}/settings/integrations`);
  const fallback = page.getByTestId('fallback-database');
  const dbIp = fallback.getByRole('radio', { name: /DB-IP City Lite/ });
  const geoLite = fallback.getByRole('radio', { name: /MaxMind GeoLite2/ });
  const save = fallback.getByRole('button', { name: 'Save', exact: true });
  await expect(dbIp).toBeChecked();
  await expect(page.getByTestId('location-lookup-state')).toHaveText('Working');
  await expect(geoLite).toBeDisabled();
  await expect(fallback.getByText('first save a working MaxMind account ID and license key')).toBeVisible();

  await enterKeys(page, 'another_license_key_0123456789');
  await expect(page.getByText('MaxMind does not accept this account ID and license key')).toBeVisible();
  await expect(geoLite).toBeDisabled();
  await enterKeys(page);
  await expect(page.getByTestId('maxmind-state')).toHaveText('Working');

  await expect(save).toBeDisabled();
  await geoLite.check();
  await expect(save).toBeEnabled();
  await dbIp.check();
  await expect(save).toBeDisabled();
  await geoLite.check();
  await save.click();
  await expect(page.getByTestId('fallback-database-state')).toHaveText('Downloading');
  await expect(fallback.getByText('Fleet uses DB-IP City Lite until GeoLite2 works')).toBeVisible();
  await openPage(page, `${address}/settings/integrations`);
  expect(await page.content()).not.toContain(exampleMaxmindKeys.licenseKey);
  await expect(geoLite).toBeChecked();

  // The worker, which downloads, does not run here.
  maxmind.failure = 'limit';
  const keys = page.getByTestId('maxmind');
  await keys.getByRole('button', { name: 'Test the saved key' }).click();
  await expect(page.getByTestId('fallback-database-state')).toHaveText('Not working');
  await expect(fallback.getByText('This MaxMind account has reached its download limit')).toBeVisible();
  await expect(page.getByTestId('location-lookup-state')).toHaveText('Not working');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
  await fallback.scrollIntoViewIfNeeded();
  await takeScreenshot(page, 'integrations-location-lookup');

  await keys.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByTestId('maxmind-state')).toHaveText('Not set');
  await expect(dbIp).toBeChecked();
  await expect(geoLite).toBeDisabled();
});

test('names GeoLite2 as the source of what it found', async ({ page, startOwnFleet }) => {
  const { address, dataDirectory } = await startOwnFleet({
    environment: environment(),
    prepare: (database) => addMachineWithNetwork(database),
  });
  await openPage(page, `${address}/settings/integrations`);
  await enterKeys(page);
  await page.getByRole('radio', { name: /MaxMind GeoLite2/ }).check();
  const fallback = page.getByTestId('fallback-database');
  await fallback.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByTestId('fallback-database-state')).toHaveText('Downloading');
  writeFileSync(geoLiteFileIn(dataDirectory, 'GeoLite2-City'), buildGeoLite('GeoLite2-City'));
  await openPage(page, `${address}/settings/integrations`);
  await expect(page.getByTestId('fallback-database-state')).toHaveText('Working');
  await expect(fallback.getByText('This product includes GeoLite Data created by MaxMind')).toBeVisible();

  await openPage(page, `${address}/machines/new`);
  await page.getByLabel('IP address', { exact: true }).fill('1.1.1.1');
  await page.getByRole('radio', { name: /Applications/ }).check();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByText('Detected from IP: Toronto, Ontario, CA')).toBeVisible();
  await expect(page.getByRole('link', { name: 'GeoLite Data created by MaxMind' })).toBeVisible();

  await openPage(page, address);
  await page.getByRole('link', { name: 'atlas', exact: true }).locator('visible=true').first().click();
  await openTab(page, 'Addresses');
  await expect(page.getByText('Network: AS64500 Example Network (GeoLite Data created by MaxMind)')).toBeVisible();
});

function addMachineWithNetwork(database: Database) {
  const primaryRoleId = database.select().from(role).where(eq(role.code, 'app')).get()?.id;
  const locationId = database.select().from(location).where(eq(location.code, 'nyc')).get()?.id;
  const { id: machineId } = database
    .insert(machine)
    .values({ name: 'atlas', kind: 'vps', lifecycle: 'active', primaryRoleId, locationId })
    .returning()
    .get();
  const firstSeenAt = new Date();
  database
    .insert(machineAddress)
    .values({ machineId, address: google, family: 'ipv4', scope: 'public', source: 'entered', firstSeenAt })
    .run();
  database
    .insert(addressLookup)
    .values({
      address: google,
      source: 'geolite2',
      networkNumber: 'AS64500',
      networkName: 'Example Network',
      lookedUpAt: firstSeenAt,
    })
    .run();
}
