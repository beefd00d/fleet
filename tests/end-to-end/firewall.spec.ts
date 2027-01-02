import type { Page } from '@playwright/test';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  expectReadableText,
  openPage,
  takeScreenshot,
  test,
} from './helpers';
import { finishCheck, showChanges, startWithMachines as start } from './firewallData';
import { done, work } from './playWorker';

async function openTab(page: Page, address: string, name: string, tab: string) {
  await openPage(page, address);
  await page.getByRole('link', { name, exact: true }).locator('visible=true').click();
  await page.getByRole('tab', { name: tab }).click();
}

test('shows the rules beside the ports, and changes a rule only after it was shown', async ({
  page,
  startOwnFleet,
}) => {
  const { address, dataDirectory } = await startOwnFleet(start);
  await openTab(page, address, 'atlas', 'Firewall');
  const rules = page.getByRole('region', { name: 'Rules' });
  const own = rules.getByRole('listitem').filter({ hasText: '8080' });
  await expect(own).toContainText('Allows TCP port 8080 from 203.0.113.0/24');
  await expect(own).toContainText('Not used by any program');
  await expect(rules.getByRole('listitem').filter({ hasText: "Fleet's setup needs this rule" }).first()).toBeVisible();
  await expect(page.getByRole('region', { name: 'Listening ports' })).toContainText('/usr/sbin/sshd');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'firewall');

  await own.getByRole('button', { name: 'Edit' }).click();
  const form = page.getByRole('dialog', { name: 'Edit the rule' });
  await expect(form.getByLabel('Port')).toHaveValue('8080');
  await form.getByLabel('Port').fill('80; reboot');
  await form.getByRole('button', { name: 'Preview the change' }).click();
  await expect(form.getByText('Enter a port such as 8080')).toBeVisible();
  await form.getByLabel('Port').fill('8081');
  await takeScreenshot(page, 'firewall-rule');
  await form.getByRole('button', { name: 'Preview the change' }).click();

  const preview = page.getByRole('dialog', { name: 'Change the firewall' });
  await expect(preview).toContainText('Nothing has been changed yet');
  await expect(preview.getByRole('button', { name: 'Make this change' })).toBeDisabled();
  await work(dataDirectory, {
    preview_change: showChanges(['Removes the rule for 8080', 'Adds the rule for 8081'], ['The machine undoes it']),
  });
  await expect(preview).toContainText('Adds the rule for 8081');
  await takeScreenshot(page, 'firewall-preview');
  await preview.getByRole('button', { name: 'Make this change' }).click();
  await expect(page).toHaveURL(/\/jobs\//);
  await work(dataDirectory, { change_firewall: done });
  await expect(page.getByText('Done').first()).toBeVisible();

  // The new rule is known only after the check that follows the job. The open tab shows it without a reload.
  await page.goBack();
  await expect(own).toBeVisible();
  await expect(page.getByText('Fleet is checking this machine now')).toBeVisible();
  finishCheck(dataDirectory, '8081');
  const changed = rules.getByRole('listitem').filter({ hasText: '8081' });
  await expect(changed.getByRole('button', { name: 'Edit' })).toBeVisible();
  await expect(own).toBeHidden();
  await expect(page.getByText('Fleet is checking this machine now')).toBeHidden();
});

test('Fix it shows what it would do, and changes nothing when there is nothing to do', async ({
  page,
  startOwnFleet,
}) => {
  const { address, dataDirectory } = await startOwnFleet(start);
  await openPage(page, `${address}/checks`);
  const finding = page
    .getByRole('list', { name: 'Not as expected' })
    .getByRole('listitem')
    // The setup of granite found this user too, which is a line to review there and no finding.
    .filter({ hasText: 'Found: mallory' })
    .last();
  await finding.getByRole('button', { name: 'Fix it' }).click();
  const preview = page.getByRole('dialog');
  await expect(preview).toContainText('Nothing has been changed yet');
  await work(dataDirectory, { preview_change: showChanges([], ['The user mallory no longer exists on this machine']) });
  await expect(preview).toContainText('The user mallory no longer exists');
  await expect(preview.getByRole('button', { name: 'Make this change' })).toBeDisabled();
  await preview.getByRole('button', { name: 'Cancel' }).click();
  await expect(preview).toBeHidden();

  await finding.getByRole('button', { name: 'Fix it' }).click();
  await expect(preview).toContainText('Nothing has been changed yet');
  await work(dataDirectory, {
    preview_change: showChanges(['Locks the user mallory', 'Writes a file\n- old line\n+ new line'], []),
  });
  await expect(preview).toContainText('+ new line');
  await takeScreenshot(page, 'fix-preview');
  await preview.getByRole('button', { name: 'Make this change' }).click();
  await expect(page).toHaveURL(/\/jobs\//);
});

test('shows only commands for the central machine, and a firewall that is off on the dashboard', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet(start);
  await openPage(page, address);
  await expect(page.getByText('Firewall').locator('visible=true').first()).toBeVisible();
  await openTab(page, address, 'cobalt', 'Firewall');
  await page.getByRole('button', { name: 'Add a rule' }).click();
  const form = page.getByRole('dialog', { name: 'Add a rule' });
  await form.getByLabel('Port').fill('8080');
  await form.getByRole('button', { name: 'Show the command' }).click();
  await expect(page.getByRole('dialog', { name: 'Change the firewall' })).toContainText(
    "sudo ufw allow proto tcp from any to any port 8080 comment 'fleet owner'",
  );
  await openTab(page, address, 'cobalt', 'Firewall');
  const rules = page.getByRole('region', { name: 'Rules' }).getByRole('listitem');
  const answer = page.getByRole('dialog', { name: 'Change the firewall' });
  await rules.filter({ hasText: 'Drops TCP port 5822' }).getByRole('button', { name: 'Remove' }).click();
  await expect(answer).toContainText('port 5822 for SSH would be open to the internet again');
  await expect(answer).toContainText('port 5000:6000');
  await expect(answer).not.toContainText('sudo');
  await expectNoSidewaysScrolling(page);
  await answer.getByRole('button', { name: 'Close' }).click();
  await rules.filter({ hasText: '5000 to 6000' }).getByRole('button', { name: 'Remove' }).click();
  await expect(answer).toContainText('sudo ufw delete <number>');
  await expect(answer).toContainText('Delete only the rule that "Allows TCP port 5000 to 6000');
  await openTab(page, address, 'granite', 'Firewall');
  await expect(page.getByText('The firewall is off', { exact: true })).toBeVisible();
});
