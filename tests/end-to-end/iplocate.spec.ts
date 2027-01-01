import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { addressLookup, location, machine, machineAddress, role } from '../../src/server/database/schema';
import { askedAddresses, exampleIplocateKey, startFakeIplocate, type FakeIplocate } from '../fakeIplocate';
import recorded from '../recorded/iplocate.json' with { type: 'json' };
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

const { google, cloudflare } = askedAddresses;

let iplocate: FakeIplocate;
test.beforeEach(async () => {
  iplocate = await startFakeIplocate();
  iplocate.places[google] = recorded.withRegion;
});
test.afterEach(() => iplocate.stop());

const environment = () => ({ FLEET_IPLOCATE_ADDRESS: iplocate.address, FLEET_SECRET_KEY: 'a'.repeat(64) });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const stateOf = (page: Page) => page.getByTestId('iplocate-state');

async function enterKey(page: Page, address: string, key = exampleIplocateKey) {
  await openPage(page, `${address}/settings/integrations`);
  const card = page.getByTestId('iplocate');
  await card.getByLabel('API key of iplocate.io').fill(key);
  await card.getByRole('button', { name: 'Test and save' }).click();
  return card;
}

async function expectToFit(page: Page) {
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
}

/** Up to the step that asks for the location. */
async function enterAddress(page: Page, address: string, ipAddress: string) {
  await openPage(page, `${address}/machines/new`);
  await page.getByLabel('IP address', { exact: true }).fill(ipAddress);
  await page.getByRole('radio', { name: /Applications/ }).check();
  await button(page, 'Continue').click();
}

test('the key of iplocate.io is entered, tested and removed, and never shown', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ environment: environment() });
  const card = await enterKey(page, address, 'some-wrong-key');
  await expect(page.getByText('iplocate.io does not accept this API key')).toBeVisible();
  await expect(stateOf(page)).toHaveText('Not set');
  await card.getByLabel('API key of iplocate.io').fill(exampleIplocateKey);
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(stateOf(page)).toHaveText('Working');
  await expect(card.getByLabel('API key of iplocate.io')).toHaveValue('');

  iplocate.failure = 'limit';
  await card.getByRole('button', { name: 'Test the saved key' }).click();
  await expect(stateOf(page)).toHaveText('Not working');
  await expect(card.getByText('The request limit of this API key is reached')).toBeVisible();
  await openPage(page, `${address}/settings/integrations`);
  expect(await page.content()).not.toContain(exampleIplocateKey);
  await expectToFit(page);
  await expectReadableText(page);
  await card.scrollIntoViewIfNeeded();
  await takeScreenshot(page, 'integrations-iplocate');

  await card.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Remove' }).click();
  await expect(stateOf(page)).toHaveText('Not set');
});

test('suggests the provider of a new machine, which the owner confirms', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ environment: environment() });
  await enterKey(page, address);
  await expect(stateOf(page)).toHaveText('Working');
  await enterAddress(page, address, google);

  await expect(page.getByText('Detected from IP: New York City, New York, US')).toBeVisible();
  const provider = page.getByRole('combobox', { name: 'Provider' });
  await expect(provider).toHaveValue('Example Cloud');
  await expect(page.getByText('A suggestion, from iplocate.io')).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'add-machine-provider');
  await button(page, 'Confirm New York').click();
  await page.getByLabel('Choose a name').fill('atlas');
  await button(page, 'Add this machine').click();
  await expect(page.locator('.ant-page-header-heading')).toContainText('app01.nyc');
  await expect(page.getByText('Example Cloud', { exact: true })).toBeVisible();
  await expect(page.getByText('New York City, New York, US (from iplocate.io)')).toBeVisible();

  await openTab(page, 'Addresses');
  const addresses = page.getByRole('region', { name: 'Public addresses' });
  await expect(addresses.getByText('Network: AS64500 Example Network (from iplocate.io)')).toBeVisible();
  await expect(addresses.getByText('Hosting: Example Cloud, us-east-1, EC2 (from iplocate.io)')).toBeVisible();
  await expectToFit(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'addresses-iplocate');
});

test('keeps the provider that the owner typed or left empty', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ environment: environment() });
  await enterKey(page, address);
  await expect(stateOf(page)).toHaveText('Working');
  await enterAddress(page, address, google);
  const provider = page.getByRole('combobox', { name: 'Provider' });
  await expect(provider).toHaveValue('Example Cloud');
  await provider.fill('Example Host');
  await button(page, 'Confirm New York').click();
  await button(page, 'Back').click();
  await expect(provider).toHaveValue('Example Host');
  await provider.fill('');
  await button(page, 'Confirm New York').click();
  await button(page, 'Back').click();
  await expect(provider).toHaveValue('');
});

test('suggests no provider without a key, and names DB-IP as the source', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ environment: environment() });
  await enterAddress(page, address, '192.0.2.30');
  await expect(page.getByText('Detected from IP: New York, New York, US')).toBeVisible();
  await expect(page.getByRole('link', { name: 'IP Geolocation by DB-IP' })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Provider' })).toHaveValue('');
  await expect(page.getByText('from iplocate.io')).toHaveCount(0);
  expect(iplocate.asked).toEqual([]);
});

test('says when an address is in a datacenter whose provider is not known', async ({ page, startOwnFleet }) => {
  const prepare = (database: Database) => {
    const primaryRoleId = database.select().from(role).where(eq(role.code, 'app')).get()?.id;
    const locationId = database.select().from(location).where(eq(location.code, 'nyc')).get()?.id;
    const { id: machineId } = database
      .insert(machine)
      .values({ name: 'atlas', kind: 'vps', lifecycle: 'active', primaryRoleId, locationId })
      .returning()
      .get();
    database
      .insert(machineAddress)
      .values({
        machineId,
        address: cloudflare,
        family: 'ipv4',
        scope: 'public',
        source: 'entered',
        firstSeenAt: new Date(),
      })
      .run();
    database
      .insert(addressLookup)
      .values({ address: cloudflare, source: 'iplocate', isHosting: true, lookedUpAt: new Date() })
      .run();
  };
  const { address } = await startOwnFleet({ prepare });
  await openPage(page, address);
  await page.getByRole('link', { name: 'atlas', exact: true }).locator('visible=true').first().click();
  await openTab(page, 'Addresses');
  await expect(page.getByText('Hosting: a datacenter of an unknown provider')).toBeVisible();
  await expect(page.getByText('Network:')).toHaveCount(0);
});
