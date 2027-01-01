import { exampleKeys, startFakePorkbun, type FakePorkbun } from '../fakePorkbun';
import { exampleClient, startFakeTailscale, type FakeTailscale } from '../fakeTailscale';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  takeScreenshot,
  test,
} from './helpers';

let porkbun: FakePorkbun;
let tailscale: FakeTailscale;
test.beforeEach(async () => {
  [porkbun, tailscale] = await Promise.all([startFakePorkbun(), startFakeTailscale()]);
});
test.afterEach(() => Promise.all([porkbun.stop(), tailscale.stop()]));

const secretKey = 'a'.repeat(64);

test('the keys of Porkbun are entered in the setup, tested, replaced and removed', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    installer: true,
    environment: { FLEET_PORKBUN_ADDRESS: porkbun.address, FLEET_SECRET_KEY: secretKey },
  });
  await openPage(page, `${address}/settings/setup`);
  const card = page.getByTestId('porkbun');
  await card.getByLabel('API key', { exact: true }).fill('something else');
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(card.getByText('Starts with pk1_')).toBeVisible();
  await card.getByLabel('API key', { exact: true }).fill(exampleKeys.apiKey);
  await card.getByLabel('Secret key').fill('sk1_wrong');
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(page.getByText('Porkbun does not accept this API key and secret')).toBeVisible();
  await expect(card.getByText('Done', { exact: true })).toHaveCount(0);
  await card.getByLabel('Secret key').fill(exampleKeys.secretKey);
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(card.getByText('Done', { exact: true })).toBeVisible();

  await openPage(page, `${address}/settings/integrations`);
  const saved = page.getByTestId('porkbun');
  await expect(page.getByTestId('porkbun-state')).toHaveText('Working');
  // On a phone the time of the test once left the name no room.
  await saved.scrollIntoViewIfNeeded();
  await expect(saved.getByText('Porkbun', { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('192.0.2.10')).toBeVisible();
  // Neither in the fields nor anywhere else in the page.
  await expect(page.getByLabel('Secret key')).toHaveValue('');
  expect(await page.content()).not.toContain(exampleKeys.secretKey);
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'integrations');
  await saved.getByRole('button', { name: 'Test the saved keys' }).click();
  await expect(page.getByText('Tested', { exact: true })).toBeVisible();
  await saved.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByTestId('porkbun-state')).toHaveText('Not set');
});

test('the client of Tailscale is entered in the setup, tested and removed', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    installer: true,
    environment: { FLEET_TAILSCALE_ADDRESS: tailscale.address, FLEET_SECRET_KEY: secretKey },
  });
  await openPage(page, `${address}/settings/setup`);
  const card = page.getByTestId('tailscale');
  await expect(card.getByRole('region', { name: 'Rule for Tailscale SSH' })).toContainText('"action": "accept"');
  await card.getByLabel('Client ID').fill(exampleClient.clientId);
  await card.getByLabel('Client secret').fill('something else');
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(card.getByText('Starts with tskey-client-')).toBeVisible();
  await card.getByLabel('Client secret').fill('tskey-client-wrong');
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(page.getByText('Tailscale does not accept this client ID and secret')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Test the saved client' })).toHaveCount(0);
  tailscale.hasServerTag = false;
  tailscale.hasDevicesScope = false;
  await card.getByLabel('Client secret').fill(exampleClient.clientSecret);
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(card.getByText('The client may not use tag:server')).toBeVisible();
  await expect(card.getByText('The client has no permission to read devices')).toBeVisible();
  await expect(card.getByText('To do', { exact: true })).toBeVisible();
  tailscale.hasServerTag = true;
  await card.getByRole('button', { name: 'Test the saved client' }).click();
  // Exact, because the texts of the card run together: "To do" and "New machines" also contain "done".
  await expect(card.getByText('Done', { exact: true })).toBeVisible();

  await openPage(page, `${address}/settings/integrations`);
  await expect(page.getByTestId('tailscale-state')).toHaveText('Working');
  await expect(page.getByText(exampleClient.clientId)).toBeVisible();
  await expect(page.getByLabel('Client secret')).toHaveValue('');
  expect(await page.content()).not.toContain(exampleClient.clientSecret);
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'integrations-tailscale');
  await page.getByTestId('tailscale').getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByTestId('tailscale-state')).toHaveText('Not set');
});

test('says what is missing when the machine has no key for secrets', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ environment: { FLEET_PORKBUN_ADDRESS: porkbun.address } });
  await openPage(page, `${address}/settings/integrations`);
  const card = page.getByTestId('porkbun');
  await card.getByLabel('API key', { exact: true }).fill(exampleKeys.apiKey);
  await card.getByLabel('Secret key').fill(exampleKeys.secretKey);
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(page.getByText('Fleet has no key to encrypt secrets with')).toBeVisible();
});
