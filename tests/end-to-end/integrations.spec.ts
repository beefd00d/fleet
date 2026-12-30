import { exampleKeys, startFakePorkbun, type FakePorkbun } from '../fakePorkbun';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  takeScreenshot,
  test,
} from './helpers';

let porkbun: FakePorkbun;
test.beforeEach(async () => {
  porkbun = await startFakePorkbun();
});
test.afterEach(() => porkbun.stop());

const secretKey = 'a'.repeat(64);

test('the keys of Porkbun are entered in the setup, tested, replaced and removed', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    installer: true,
    environment: { FLEET_PORKBUN_ADDRESS: porkbun.address, FLEET_SECRET_KEY: secretKey },
  });
  await openPage(page, `${address}/settings/setup`);
  const card = page.getByTestId('porkbun');
  await expect(card.getByTestId('porkbun-state')).toHaveText('Not set');
  await card.getByLabel('API key', { exact: true }).fill('something else');
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(card.getByText('Starts with pk1_')).toBeVisible();
  await card.getByLabel('API key', { exact: true }).fill(exampleKeys.apiKey);
  await card.getByLabel('Secret key').fill('sk1_wrong');
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(page.getByText('Porkbun does not accept this API key and secret')).toBeVisible();
  await expect(card.getByTestId('porkbun-state')).toHaveText('Not set');
  await card.getByLabel('Secret key').fill(exampleKeys.secretKey);
  await card.getByRole('button', { name: 'Test and save' }).click();
  await expect(card.getByTestId('porkbun-state')).toHaveText('Set');
  await expect(card.getByText('Fleet can create names in example.dev')).toBeVisible();
  await expect(card.getByText('Done')).toBeVisible();

  await openPage(page, `${address}/settings/integrations`);
  await expect(page.getByTestId('porkbun-state')).toHaveText('Set');
  await expect(page.getByText('192.0.2.10')).toBeVisible();
  // Neither in the fields nor anywhere else in the page.
  await expect(page.getByLabel('Secret key')).toHaveValue('');
  expect(await page.content()).not.toContain(exampleKeys.secretKey);
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'integrations');
  await page.getByRole('button', { name: 'Test the saved keys' }).click();
  await expect(page.getByText('Tested', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByTestId('porkbun-state')).toHaveText('Not set');
});

test('says what is missing when the machine has no key for secrets', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ environment: { FLEET_PORKBUN_ADDRESS: porkbun.address } });
  await openPage(page, `${address}/settings/integrations`);
  await page.getByLabel('API key', { exact: true }).fill(exampleKeys.apiKey);
  await page.getByLabel('Secret key').fill(exampleKeys.secretKey);
  await page.getByRole('button', { name: 'Test and save' }).click();
  await expect(page.getByText('Fleet has no key to lock secrets with')).toBeVisible();
});
