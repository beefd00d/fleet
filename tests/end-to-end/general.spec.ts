import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  takeScreenshot,
  test,
} from './helpers';

test('changes how much Fleet does at the same time', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet();
  await openPage(page, `${address}/settings/general`);
  const limits = page.locator('#work-limits');
  const machines = page.getByRole('textbox', { name: 'Machines at the same time' });
  await expect(machines).toHaveValue('4');
  await machines.fill('8');
  await limits.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Saved. It takes effect immediately, without a restart')).toBeVisible();
  await page.reload({ waitUntil: 'networkidle' });
  await expect(machines).toHaveValue('8');
  const jobs = page.getByRole('textbox', { name: 'Jobs at the same time' });
  await expect(jobs).toHaveValue('3');

  await machines.fill('11');
  await jobs.fill('9');
  await limits.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Enter a number from 1 to 10')).toBeVisible();
  await expect(page.getByText('Enter a number from 2 to 4')).toBeVisible();
  await expect(machines).toHaveValue('11');
  await page.reload({ waitUntil: 'networkidle' });
  await expect(machines).toHaveValue('8');
});

test('an empty list of reserved names leaves nothing to do', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet();
  const reserved = page.getByTestId('reserved_names');
  const names = reserved.getByLabel('One name per line');
  const panel = page.getByTestId('getting-started');
  const save = async (text: string) => {
    await openPage(page, `${address}/settings/general`);
    await names.fill(text);
    await reserved.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  };
  const expectNothingToDo = async () => {
    await openPage(page, address);
    await expect(panel.getByRole('link', { name: 'Porkbun' })).toBeVisible();
    await expect(panel.getByRole('link', { name: 'Reserved names' })).toHaveCount(0);
  };

  await openPage(page, address);
  await expect(panel.getByRole('link', { name: 'Reserved names' })).toBeVisible();
  await save('copper app01.nyc');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'general');
  await expectNothingToDo();
  await save('');
  await expectNothingToDo();
});
