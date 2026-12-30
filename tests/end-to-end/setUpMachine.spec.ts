import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { machine } from '../../src/server/database/schema';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  takeScreenshot,
  test,
} from './helpers';
import { addManyMachines } from './manyMachines';

// The first draft in `addManyMachines`, with the role Applications.
const draftName = 'machine-07';
const draftAddress = '203.0.113.7';
const password = 'pass word $`"\' example';

// The page asks for the job once a second, and other work on this computer can slow the answer.
const jobTime = { timeout: 15_000 };

const steps = (page: Page) => page.getByRole('list', { name: 'Steps' }).getByRole('listitem');

async function openSetup(page: Page, address: string) {
  await openPage(page, address);
  await page.getByRole('link', { name: draftName, exact: true }).locator('visible=true').click();
  await page.getByRole('button', { name: 'Set up', exact: true }).click();
  await expect(page.locator('.ant-page-header-heading')).toContainText(`Set up ${draftName}`);
}

async function readFingerprint(page: Page) {
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByTestId('fingerprint')).toBeVisible(jobTime);
}

async function expectToFit(page: Page) {
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
}

test('sets up a machine with a password, which is kept nowhere', async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({ installer: true, prepare: addManyMachines });
  const sent: string[] = [];
  page.on('request', (request) => {
    if ((request.postData() ?? '').includes('pass word') || request.url().includes('pass')) sent.push(request.url());
  });
  const answers: Promise<string>[] = [];
  page.on('response', (response) => {
    if (response.url().includes('/_serverFn/')) answers.push(response.text().catch(() => ''));
  });
  await openSetup(page, fleet.address);

  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Enter the password')).toBeVisible();
  await page.getByLabel('User', { exact: true }).fill('Not A User');
  await expect(page.getByText('Enter the name of a Linux user')).toBeVisible();
  await page.getByLabel('User', { exact: true }).fill('debian');
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByLabel('Password for sudo').fill(password);
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-connection');
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByText(`Looking for ${draftAddress} on port 22`)).toBeVisible();
  await expect(page.getByTestId('fingerprint')).toHaveText(/^SHA256:[A-Za-z0-9+/]{43}$/, jobTime);
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-fingerprint');
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(steps(page)).toHaveCount(14);
  await expect(steps(page).filter({ hasText: 'Skipped' })).toHaveCount(4);
  await expect(steps(page).filter({ hasText: 'Install the Pulse agent' })).toContainText('Pulse is not connected');
  await expect(steps(page).filter({ hasText: 'Turn on the firewall' })).toContainText('80 and 443');
  await expect(page.getByRole('region', { name: 'What cannot be undone' })).toBeVisible();
  await expect(page.getByText('debian, with the password you entered')).toBeVisible();
  await expect(page.getByText(password)).toHaveCount(0);
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-review');
  // Nothing before this button sends it.
  expect(sent).toEqual([]);

  await page.getByRole('button', { name: `Set up ${draftName}` }).click();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  await expect(page.locator('.ant-page-header-heading')).toContainText('Set up the machine');
  expect(sent).toHaveLength(1);

  const allAnswers = (await Promise.all(answers)).join('\n');
  // Proof that the answers could be read.
  expect(allAnswers).toContain('SHA256:');
  expect(allAnswers).not.toContain('pass word');
  expect(fleet.output()).not.toContain('pass word');
  for (const file of readdirSync(fleet.dataDirectory, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) expect(readFileSync(join(file.parentPath, file.name)).includes('pass word')).toBe(false);
  }

  await page.getByRole('link', { name: 'Back to the machine' }).click();
  await page.getByRole('button', { name: 'Set up', exact: true }).click();
  await expect(page.getByText('A job of this machine has not finished')).toBeVisible();
  await expect(page.getByLabel('User', { exact: true })).toHaveValue('debian');
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
});

test("shows Fleet's key and the command that copies it", async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openSetup(page, address);
  await page.getByRole('radio', { name: /With my own SSH key/ }).check();
  await page.getByLabel('SSH port').fill('2222');
  await expect(page.getByText(`ssh-copy-id -f -i ./fleet.pub -p 2222 root@${draftAddress}`)).toBeVisible();
  await page.getByLabel('User', { exact: true }).fill('$(id)');
  await expect(page.getByText('ssh-copy-id')).toHaveCount(0);
  await page.getByLabel('User', { exact: true }).fill('root');
  await page.getByText('RSA 4096').click();
  await expect(page.getByText('ssh-rsa AAAAexample-only fleet')).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download public key' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('fleet.pub');
  expect(readFileSync(await file.path(), 'utf8')).toBe('ssh-rsa AAAAexample-only fleet\n');
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-copy-key');
  await page.getByRole('button', { name: "I've run it" }).click();
  await expect(page.getByTestId('fingerprint')).toBeVisible(jobTime);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText("root, with Fleet's key")).toBeVisible();
});

test('continues over Tailscale when SSH does not answer', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openSetup(page, address);
  await page.getByLabel('SSH port').fill('9');
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText(`${draftAddress} did not answer on port 9`)).toBeVisible(jobTime);
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-no-answer');
  await page.getByRole('button', { name: 'Connect without SSH' }).click();

  await expect(page.getByRole('button', { name: 'Continue' }).locator('visible=true')).toBeDisabled();
  await page.getByRole('button', { name: 'Make the command' }).click();
  await expect(page.getByText(`--hostname=${draftName} --auth-key=tskey-auth-example-`)).toBeVisible();
  await expect(page.getByText('works once and expires in an hour')).toBeVisible();
  await page.getByText('The console cannot paste').click();
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-console');

  await page.getByRole('button', { name: 'Enter the Tailscale address' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add an address' });
  await dialog.getByLabel('IP address').fill('100.64.0.7');
  await dialog.getByRole('button', { name: 'Add' }).click();
  await expect(page.getByRole('radio', { name: '100.64.0.7' })).toBeChecked();
  await page.getByRole('button', { name: 'Continue' }).locator('visible=true').click();
  await expect(page.getByTestId('fingerprint')).toBeVisible(jobTime);
  await page.getByRole('button', { name: 'Continue' }).locator('visible=true').click();
  await expect(page.getByText('root, over Tailscale')).toBeVisible();
  await expect(page.getByText('100.64.0.7, port 22')).toBeVisible();
});

test('starts a machine at home with the command', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    prepare: (database: Database) => {
      addManyMachines(database);
      database.update(machine).set({ hosting: 'home' }).where(eq(machine.name, draftName)).run();
    },
  });
  await openSetup(page, address);
  await expect(page.getByText('Fleet runs outside your home')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Back', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Make the command' }).click();
  await expect(page.getByText('On the machine itself').first()).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-home');
});

test('warns about another fingerprint until it is accepted', async ({ page, startOwnFleet }) => {
  // Goes through the first steps several times.
  test.slow();
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openSetup(page, address);
  await page.getByLabel('SSH port').fill('2200');
  await page.getByLabel('Password', { exact: true }).fill(password);
  await readFingerprint(page);
  await expect(page.getByText('The fingerprint is not the one from before')).toHaveCount(0);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await readFingerprint(page);
  await expect(page.getByText('The fingerprint is not the one from before')).toBeVisible();
  await takeScreenshot(page, 'set-up-fingerprint-changed');
  // The same answer again is no reason to trust it, on this page and after loading it again.
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await readFingerprint(page);
  await expect(page.getByText('The fingerprint is not the one from before')).toBeVisible();
  await openPage(page, page.url());
  await page.getByLabel('Password', { exact: true }).fill(password);
  await expect(page.getByLabel('SSH port')).toHaveValue('2200');
  await readFingerprint(page);
  await expect(page.getByText('The fingerprint is not the one from before')).toBeVisible();
  await page.getByRole('button', { name: 'I know why it changed' }).click();
  await expect(steps(page)).toHaveCount(14);
});

test('asks before a third login after two refused ones', async ({ page, startOwnFleet }) => {
  // Goes through the first steps several times.
  test.slow();
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openSetup(page, address);
  const review = async () => {
    await page.getByLabel('Password', { exact: true }).fill(password);
    await readFingerprint(page);
    await page.getByRole('button', { name: 'Continue' }).click();
  };
  await page.getByLabel('User', { exact: true }).fill('refused');
  await review();
  const start = page.getByRole('button', { name: `Set up ${draftName}` });
  const question = page.getByRole('dialog', { name: /The machine refused 2 logins/ });
  for (let refusal = 1; refusal <= 2; refusal++) {
    await start.click();
    await expect(page.getByText('The machine refused the login')).toBeVisible();
    await page.goBack();
    await review();
  }
  await start.click();
  await expect(question).toBeVisible();
  await takeScreenshot(page, 'set-up-refused');
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect(question).toBeHidden();
  // A click while the button still shows that it is busy is lost.
  await expect(start).not.toHaveClass(/ant-btn-loading/);
  await start.click();
  await question.getByRole('button', { name: 'Try anyway' }).click();
  // Not the address, which changes before the page does.
  await expect(page.getByText('The machine refused the login')).toBeVisible();

  // Silence after refused logins can be a ban.
  await page.goBack();
  await page.getByLabel('SSH port').fill('9');
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('The machine refused 3 logins shortly before')).toBeVisible(jobTime);
  await expect(page.getByText('sudo fail2ban-client status sshd')).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-banned');
});

test('does not set up the machine that Fleet runs on', async ({ page }) => {
  await openPage(page, '/');
  await page.getByRole('link', { name: 'atlas', exact: true }).locator('visible=true').click();
  await expect(page.locator('.ant-page-header-heading')).toContainText('atlas');
  await expect(page.getByRole('button', { name: 'Set up', exact: true })).toHaveCount(0);
  await openPage(page, `${page.url()}/setup`);
  await expect(page.getByText('Fleet does not set up the machine that it runs on')).toBeVisible();
  expect((await page.request.get('/machines/00000000-0000-4000-8000-000000000000/setup')).status()).toBe(404);
  expect((await page.request.get('/jobs/00000000-0000-4000-8000-000000000000')).status()).toBe(404);
});

test('follows a job while the browser believes that it is offline', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ prepare: addManyMachines });
  await openSetup(page, address);
  // What the browser does when a network interface of the computer goes away. Tailscale can still work then.
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await page.getByLabel('Password', { exact: true }).fill(password);
  await readFingerprint(page);
});
