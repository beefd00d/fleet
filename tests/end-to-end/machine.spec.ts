import type { Page } from '@playwright/test';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  takeScreenshot,
  test,
} from './helpers';
import { addManyMachines } from './manyMachines';

async function openMachine(page: Page, name: string) {
  await page.getByRole('link', { name, exact: true }).locator('visible=true').click();
  await expect(page.locator('.ant-page-header-heading')).toContainText(name);
}

test('shows a machine and saves only what the owner confirmed', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  await expect(page.getByText('No monitoring is connected yet')).toBeVisible();
  await expect(page.getByText('ssh alex@machine-01')).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'machine-overview');

  await page.getByRole('button', { name: 'Edit details' }).click();
  const form = page.getByRole('dialog', { name: 'Edit details' });
  await form.getByLabel('Purpose').fill('Photo library');
  await form.getByLabel('Price per term').fill('60');
  await form.getByLabel('Term', { exact: true }).fill('12');
  await form.getByLabel('Emergency console').fill('javascript:alert(1)');
  await takeScreenshot(page, 'machine-edit');
  await form.getByRole('button', { name: 'Review changes' }).click();
  await expect(form.getByText('Use an address that starts with https://')).toBeVisible();
  await form.getByLabel('Emergency console').fill('https://console.example.dev');
  await form.getByRole('button', { name: 'Review changes' }).click();

  const question = page.getByRole('dialog', { name: 'Save these changes?' });
  await expect(question.getByText('Number 1 → Photo library')).toBeVisible();
  await expect(question.getByText('$24.00 → $60.00')).toBeVisible();
  await expect(question.getByRole('term')).toHaveCount(3);
  await expect(form.getByText('Use an address that starts with https://')).toBeHidden();
  await takeScreenshot(page, 'machine-confirm');
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect(question).toBeHidden();
  await form.getByRole('button', { name: 'Review changes' }).click();
  await question.getByRole('button', { name: 'Save' }).click();
  await expect(form).toBeHidden();
  await expect(page.getByText('Photo library').first()).toBeVisible();

  await page.getByRole('tab', { name: 'Costs and traffic' }).click();
  await expect(page.getByText('$5.00')).toBeVisible();
  await takeScreenshot(page, 'machine-costs');
  await page.getByRole('tab', { name: 'Events' }).click();
  await expect(page.getByText('Purpose: Number 1 → Photo library')).toBeVisible();
  await expect(page.getByText('owner@example.dev').first()).toBeVisible();
  await takeScreenshot(page, 'machine-events');
});

test('empties fields, and notices a change from elsewhere', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  const form = page.getByRole('dialog', { name: 'Edit details' });
  const question = page.getByRole('dialog', { name: 'Save these changes?' });
  await page.getByRole('button', { name: 'Edit details' }).click();
  await form.getByLabel('Purpose').fill('');
  await form.getByLabel('Term', { exact: true }).fill('');
  await form.getByRole('button', { name: 'Review changes' }).click();
  await expect(question.getByText('Number 1 → empty')).toBeVisible();
  await expect(question.getByText('12 months → empty')).toBeVisible();
  await question.getByRole('button', { name: 'Save' }).click();
  await expect(form).toBeHidden();

  await page.getByRole('button', { name: 'Edit details' }).click();
  await form.getByLabel('Product name').fill('Small');
  const other = await page.context().newPage();
  await openPage(other, page.url());
  await other.getByRole('button', { name: 'Edit details' }).click();
  await other.getByRole('dialog', { name: 'Edit details' }).getByLabel('Purpose').fill('Changed elsewhere');
  await other.getByRole('button', { name: 'Review changes' }).click();
  await other.getByRole('dialog', { name: 'Save these changes?' }).getByRole('button', { name: 'Save' }).click();
  await expect(other.getByText('Changed elsewhere').first()).toBeVisible();
  await other.close();
  // What the browser does when the owner comes back to this tab.
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByText('Changed elsewhere').first()).toBeAttached();
  await expect(form.getByLabel('Product name')).toHaveValue('Small');
  await form.getByRole('button', { name: 'Review changes' }).click();
  await question.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('This machine was changed after you opened the page')).toBeVisible();
  await expect(form.getByLabel('Product name')).toHaveValue('Small');
});

test('offers a new identifier with a new role', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  await page.getByRole('button', { name: 'Change role or location' }).click();
  const form = page.getByRole('dialog', { name: 'Change role or location' });
  await expect(form.getByRole('button', { name: 'Review changes' })).toBeDisabled();
  await form.getByRole('radio', { name: /Storage and backups/ }).check();
  await expect(form.getByTestId('identifier')).toHaveText('sto01.nyc');
  await takeScreenshot(page, 'machine-assign');
  await form.getByRole('button', { name: 'Review changes' }).click();
  const question = page.getByRole('dialog', { name: 'Change machine-01?' });
  await expect(question.getByText('app01.nyc → sto01.nyc')).toBeVisible();
  await question.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.ant-page-header-heading')).toContainText('sto01.nyc');
});

test('gives a kept identifier back with the old role', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  const form = page.getByRole('dialog', { name: 'Change role or location' });
  const question = page.getByRole('dialog', { name: 'Change machine-01?' });
  const chooseRole = async (role: RegExp) => {
    await page.getByRole('button', { name: 'Change role or location' }).click();
    await form.getByRole('radio', { name: role }).check();
    await expect(form.getByTestId('identifier')).toBeVisible();
  };
  const save = async () => {
    await form.getByRole('button', { name: 'Review changes' }).click();
    await question.getByRole('button', { name: 'Save' }).click();
    await expect(form).toBeHidden();
  };

  await chooseRole(/Storage and backups/);
  await form.getByRole('radio', { name: 'Keep app01.nyc' }).check();
  await save();
  await chooseRole(/Applications/);
  await expect(form.getByTestId('identifier')).toHaveText('app01.nyc');
  await save();
  await expect(page.locator('.ant-page-header-heading')).toContainText('app01.nyc');
});

test('keeps the addresses in order', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openPage(page, address);
  await openMachine(page, 'machine-01');
  await page.getByRole('tab', { name: 'Addresses' }).click();
  const add = async (text: string) => {
    await page.getByRole('button', { name: 'Add an address' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add an address' });
    await dialog.getByLabel('IP address').fill(text);
    await dialog.getByRole('button', { name: 'Add' }).click();
    return dialog;
  };
  const item = (text: string) =>
    page.getByRole('region', { name: 'Public addresses' }).getByRole('listitem').filter({ hasText: text });

  await expect(await add('2001:DB8:0::20')).toBeHidden();
  await expect(item('2001:db8::20').getByText('Primary', { exact: true })).toBeVisible();
  await expect(await add('203.0.113.200')).toBeHidden();
  await expect(item('203.0.113.200').getByText('Primary', { exact: true })).toHaveCount(0);
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'machine-addresses');

  await item('203.0.113.200').getByRole('button', { name: 'Make primary' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Make primary' }).click();
  await expect(item('203.0.113.200').getByText('Primary', { exact: true })).toBeVisible();
  await item('203.0.113.200').getByRole('button', { name: 'Label' }).click();
  await page.getByRole('dialog').getByLabel('Label').fill('Mail');
  await page.getByRole('button', { name: 'Save label' }).click();
  await expect(item('203.0.113.200').getByText('Mail')).toBeVisible();
  await item('2001:db8::20').getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Remove' }).click();
  await expect(item('2001:db8::20')).toHaveCount(0);

  // The address of another machine is refused.
  const dialog = await add('203.0.113.2');
  await expect(page.getByText('203.0.113.2 already belongs to machine-02')).toBeVisible();
  await expect(dialog).toBeVisible();
});

test('shows what was detected, and where it comes from', async ({ page }) => {
  await openPage(page, '/');
  await openMachine(page, 'atlas');
  await expect(page.getByText('Detected on the machine')).toBeVisible();
  await expect(page.getByRole('link', { name: '1 disk' })).toBeVisible();
  await expect(page.getByText('Public IPv4').locator('..')).toContainText('192.0.2.10');
  await expect(page.getByText('Public IPv6').locator('..')).toContainText('2001:db8::10');
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'machine-detected');
  await page.getByRole('tab', { name: 'Addresses' }).click();
  const group = (name: string) => page.getByRole('region', { name }).getByRole('listitem');
  await expect(page.getByRole('heading', { level: 3 })).toHaveText(['Public', 'Tailscale', 'Private']);
  await expect(group('Public addresses')).toContainText([/192\.0\.2\.10.*Primary/, /2001:db8::10.*Primary/]);
  await expect(group('Public addresses').first()).toContainText('Reverse DNS: atlas.example.dev');
  await expect(group('Public addresses').last()).toContainText('In the range 2001:db8::/64');
  await expect(group('Public addresses').first()).not.toContainText('looked up');
  await group('Public addresses')
    .first()
    .getByText(/Reverse DNS/)
    .locator('span')
    .hover();
  await expect(page.getByRole('tooltip')).toContainText('Last looked up');
  await expect(group('Public addresses').last()).toContainText('Reverse DNS: none');
  const [network, anchor] = [group('Private addresses').first(), group('Private addresses').last()];
  await expect(network).toContainText("The provider's private network on eth1");
  await expect(anchor).toContainText("The provider's internal address on eth0");
  await expect(anchor).not.toContainText('Reverse DNS');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'machine-detected-addresses');
});

test('answers a machine that does not exist', async ({ page }) => {
  const response = await page.request.get('/machines/00000000-0000-4000-8000-000000000000');
  expect(response.status()).toBe(404);
  expect((await page.request.get('/machines/no-id')).status()).toBe(404);
});
