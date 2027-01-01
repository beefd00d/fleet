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
  await expect(page.getByText('Saved. It holds from now on, without a restart')).toBeVisible();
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

test('the reserved names are the same here and in the first-run setup, and an empty list leaves nothing to do', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet();
  const general = `${address}/settings/general`;
  const reserved = page.getByTestId('reserved_names');
  const names = reserved.getByLabel('One name on each line');
  const save = reserved.getByRole('button', { name: 'Save', exact: true });
  const isSaved = () => expect(page.getByText('Saved', { exact: true })).toBeVisible();

  await openPage(page, `${address}/settings/setup`);
  await expect(reserved.getByText('To do')).toBeVisible();
  await openPage(page, general);
  await names.fill('copper app01.nyc');
  await save.click();
  await isSaved();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'general');
  await openPage(page, `${address}/settings/setup`);
  await expect(reserved.getByText('Done')).toBeVisible();
  await expect(names).toHaveValue('copper app01.nyc');

  await openPage(page, general);
  await names.fill('');
  await save.click();
  await isSaved();
  await openPage(page, `${address}/settings/setup`);
  await expect(reserved.getByText('Skipped')).toBeVisible();
  await expect(names).toHaveValue('');
});
