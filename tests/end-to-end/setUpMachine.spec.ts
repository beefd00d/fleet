import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { location, machine, machineAddress, role } from '../../src/server/database/schema';
import { saveAccess } from '../../src/server/ssh/access';
import { StepFailure } from '../../src/worker/jobContext';
import { exampleAuthKey, exampleClient, startFakeTailscale } from '../fakeTailscale';
import type { RunningFleet } from '../startFleet';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  expectReadableText,
  openPage,
  pick,
  takeScreenshot,
  test,
} from './helpers';
import { addManyMachines } from './manyMachines';
import {
  addFleetKeys,
  done,
  exampleHostKey,
  examplePublicKeys,
  otherHostKey,
  refusePassword,
  showHostKey,
  work,
} from './playWorker';

// The first draft in `addManyMachines`, with the role Applications.
const draftName = 'machine-07';
const draftAddress = '203.0.113.7';
const password = 'pass word $`"\' example';
const changedTitle = 'The fingerprint has changed';
const elsewhereTitle = 'The fingerprint at this address is not the known one of this machine';
const firstContact = /^This is the first contact/;

// The page asks for the job once a second, and other work on this computer can slow the answer.
const jobTime = { timeout: 15_000 };

const steps = (page: Page) => page.getByRole('list', { name: 'Steps' }).getByRole('listitem');
// The form of the connection stays on the page while it is hidden.
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).locator('visible=true');

function prepare(database: Database) {
  addManyMachines(database);
  addFleetKeys(database);
}

function addCentralMachine(database: Database) {
  const [primaryRole] = database.select().from(role).where(eq(role.code, 'mgt')).all();
  const [place] = database.select().from(location).where(eq(location.inUse, true)).all();
  if (!primaryRole || !place) throw new Error('The first roles and locations are missing');
  const { id: machineId } = database
    .insert(machine)
    .values({
      name: 'atlas',
      kind: 'vps',
      isCentral: true,
      lifecycle: 'active',
      primaryRoleId: primaryRole.id,
      locationId: place.id,
      sequence: 1,
      identifier: `mgt01.${place.code}`,
    })
    .returning()
    .get();
  const kind = { family: 'ipv4', scope: 'public', source: 'detected', isPrimary: true } as const;
  database
    .insert(machineAddress)
    .values({ machineId, address: '192.0.2.10', ...kind, firstSeenAt: new Date() })
    .run();
}

async function openSetup(page: Page, { address }: RunningFleet) {
  await openPage(page, address);
  await page.getByRole('link', { name: draftName, exact: true }).locator('visible=true').click();
  await button(page, 'Set up').click();
  await expect(page.locator('.ant-page-header-heading')).toContainText(`Set up ${draftName}`);
}

async function readFingerprint(page: Page, { dataDirectory }: RunningFleet, hostKey = exampleHostKey) {
  await button(page, 'Continue').click();
  await expect(page.getByText(/^Connecting to/)).toBeVisible();
  await work(dataDirectory, { read_host_key: showHostKey(hostKey) });
  await expect(page.getByTestId('fingerprint')).toBeVisible(jobTime);
}

async function testLogin(page: Page, { dataDirectory }: RunningFleet, step = done) {
  await expect(page.getByText(/^Logging in to/)).toBeVisible();
  await work(dataDirectory, { test_login: step });
}

async function expectGuideAt(page: Page, heading: string) {
  await button(page, 'Guide to this setup').click();
  await expect(page.getByRole('dialog').getByRole('heading', { name: heading, exact: true })).toBeInViewport();
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
}

async function expectToFit(page: Page) {
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
}

test('sets up a machine with a password, which is kept nowhere', async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({ installer: true, prepare });
  const sent: string[] = [];
  page.on('request', (request) => {
    if ((request.postData() ?? '').includes('pass word') || request.url().includes('pass')) sent.push(request.url());
  });
  const answers: Promise<string>[] = [];
  page.on('response', (response) => {
    if (response.url().includes('/_serverFn/')) answers.push(response.text().catch(() => ''));
  });
  await openSetup(page, fleet);
  await expectGuideAt(page, 'Connect it');
  await expectReadableText(page);

  await button(page, 'Continue').click();
  await expect(page.getByText('Enter the password')).toBeVisible();
  await expectReadableText(page);
  await page.getByLabel('User', { exact: true }).fill('Not A User');
  await expect(page.getByText('Enter the name of a Linux user')).toBeVisible();
  await page.getByLabel('User', { exact: true }).fill('debian');
  await page.getByLabel('Password', { exact: true }).fill(password);
  await expect(page.getByText('Only if it differs from the password above.')).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-connection');
  await readFingerprint(page, fleet);
  await expect(page.getByTestId('fingerprint')).toHaveText(/^SHA256:[A-Za-z0-9+/]{43}$/);
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-fingerprint');
  await expectGuideAt(page, 'Compare the fingerprint');
  // Nothing before the owner has seen the fingerprint sends it.
  expect(sent).toEqual([]);
  await button(page, 'Continue').click();
  await testLogin(page, fleet);

  await expect(steps(page)).toHaveCount(14, jobTime);
  await expect(steps(page).filter({ hasText: 'Install the Pulse agent' })).toContainText('Pulse is not connected');
  await expect(steps(page).filter({ hasText: 'Turn on the firewall' })).toContainText('80 and 443');
  await expect(page.getByRole('region', { name: 'What cannot be undone' })).toBeVisible();
  await expect(steps(page).filter({ hasText: 'Close public SSH' })).toContainText('public SSH');
  await expect(page.getByText('debian, with the password you entered')).toBeVisible();
  await expect(page.getByText(password)).toHaveCount(0);
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-review');
  await expectGuideAt(page, 'Start it');
  await button(page, `Set up ${draftName}`).click();
  await expect(page.locator('.ant-page-header-heading')).toContainText('Set up the machine');
  // For the test of the login and for the setup.
  expect(sent).toHaveLength(2);

  const allAnswers = (await Promise.all(answers)).join('\n');
  // Proof that the answers could be read.
  expect(allAnswers).toContain('SHA256:');
  expect(allAnswers).not.toContain('pass word');
  expect(fleet.output()).not.toContain('pass word');
  for (const file of readdirSync(fleet.dataDirectory, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) expect(readFileSync(join(file.parentPath, file.name)).includes('pass word')).toBe(false);
  }

  await page.getByRole('link', { name: draftName }).click();
  await button(page, 'Set up').click();
  await expect(page.getByText('Another job for this machine has not finished')).toBeVisible();
  await expect(page.getByLabel('User', { exact: true })).toHaveValue('debian');
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
});

test("shows Fleet's key and the command that copies it", async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({ installer: true, prepare });
  await openSetup(page, fleet);
  await page.getByRole('radio', { name: /With my own SSH key/ }).check();
  await page.getByLabel('SSH port').fill('2222');
  await expect(page.getByText(`ssh-copy-id -f -i ./fleet-ed25519.pub -p 2222 root@${draftAddress}`)).toBeVisible();
  await page.getByLabel('User', { exact: true }).fill('$(id)');
  await expect(page.getByText('ssh-copy-id')).toHaveCount(0);
  await page.getByLabel('User', { exact: true }).fill('root');
  await page.getByText('RSA 4096').click();
  await expect(page.getByText(examplePublicKeys.rsa4096)).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download public key' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('fleet-rsa4096.pub');
  expect(readFileSync(await file.path(), 'utf8')).toBe(`${examplePublicKeys.rsa4096}\n`);
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-copy-key');
  await button(page, 'I have run it').click();
  await expect(page.getByText(`Connecting to ${draftAddress} on port 2222`)).toBeVisible();
  await work(fleet.dataDirectory, { read_host_key: showHostKey() });
  const request = page.waitForRequest((sent) => (sent.postData() ?? '').includes('fleet_key'));
  await button(page, 'Continue').click();
  // The kind that was copied, because Fleet offers only one.
  expect((await request).postData()).toContain('rsa4096');
  await testLogin(page, fleet);
  await expect(page.getByText("root, with Fleet's key")).toBeVisible(jobTime);
});

test('continues over Tailscale when SSH does not answer', async ({ page, startOwnFleet }) => {
  // Goes through the first steps several times.
  test.slow();
  const tailscale = await startFakeTailscale();
  const fleet = await startOwnFleet({
    installer: true,
    prepare,
    environment: {
      FLEET_TAILSCALE_ADDRESS: tailscale.address,
      FLEET_TAILSCALE_CLIENT_ID: exampleClient.clientId,
      FLEET_TAILSCALE_CLIENT_SECRET: exampleClient.clientSecret,
    },
  });
  await openSetup(page, fleet);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await button(page, 'Continue').click();
  await expect(page.getByText(`Connecting to ${draftAddress} on port 22`)).toBeVisible();
  await work(fleet.dataDirectory, {
    read_host_key: () => Promise.reject(new StepFailure('Port 22 does not answer', 'no_answer')),
  });
  await expect(page.getByText('Port 22 does not answer')).toBeVisible(jobTime);
  await expect(page.getByText('Does a firewall at the provider allow this port?')).toBeVisible();
  await expect(page.getByText('fail2ban-client')).toHaveCount(0);
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-no-answer');
  await button(page, 'Connect without SSH').click();

  await button(page, 'Create the command').click();
  await expect(page.getByText(`tailscale up --ssh --hostname=${draftName} --auth-key=${exampleAuthKey}`)).toBeVisible();
  await expect(page.getByText('works once and expires in an hour')).toBeVisible();
  await page.getByText('The console does not support pasting').click();
  await expect(
    page.getByText(`sudo tailscale up --ssh --hostname=${draftName} --advertise-tags=tag:server`, { exact: true }),
  ).toBeVisible();
  // This Fleet does not know the name of its tailnet, so it cannot look the machine up.
  await button(page, 'Find it on the tailnet').click();
  await expect(page.getByText('Fleet does not know the name of your tailnet yet')).toBeVisible();
  await page.getByText('Use an address instead').click();
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-console');

  await button(page, 'Enter the Tailscale address').click();
  const dialog = page.getByRole('dialog', { name: 'Add an address' });
  await dialog.getByLabel('IP address').fill('100.64.0.7');
  await dialog.getByRole('button', { name: 'Add' }).click();
  await button(page, 'Use 100.64.0.7').click();
  const throughTailscale = page.getByRole('radio', { name: /^With Tailscale SSH/ });
  await expect(throughTailscale).toBeChecked();
  await expect(page.getByLabel('SSH port')).toHaveValue('22');
  await expect(page.getByLabel('SSH port')).toBeDisabled();
  await expect(page.getByLabel('Password', { exact: true })).toHaveCount(0);
  // A machine that Fleet has set up before has its own SSH server on another port there.
  await page.getByRole('radio', { name: /^With Fleet's key/ }).click();
  await expect(page.getByLabel('SSH port')).toHaveValue('5822');
  await page.getByLabel('SSH port').fill('22');
  await button(page, 'Continue').click();
  await expect(page.getByText('Tailscale SSH uses port 22 here')).toBeVisible();
  await throughTailscale.click();
  await expect(page.getByLabel('SSH port')).toHaveValue('22');
  await readFingerprint(page, fleet);
  await button(page, 'Continue').click();
  await testLogin(page, fleet, () =>
    Promise.reject(new StepFailure('Your Tailscale policy refuses', 'tailscale_ssh_refused')),
  );
  await expect(page.getByRole('region', { name: 'Rule for Tailscale SSH' })).toContainText(
    '"src":    ["tag:fleet"]',
    jobTime,
  );
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-tailscale-rule');
  await button(page, 'Try again').click();
  await testLogin(page, fleet);
  await expect(page.getByText('root, with Tailscale SSH')).toBeVisible(jobTime);
  await tailscale.stop();
});

test('starts a machine at home with the command', async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({
    installer: true,
    prepare: (database: Database) => {
      prepare(database);
      database.update(machine).set({ hosting: 'home' }).where(eq(machine.name, draftName)).run();
    },
  });
  await openSetup(page, fleet);
  await expect(page.getByText('Fleet runs outside your home')).toBeVisible();
  await expect(button(page, 'Back')).toHaveCount(0);
  await button(page, 'Create the command').click();
  await expect(page.getByText('Tailscale is not set up. Enter its OAuth client')).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-home');
});

test('sets up the second machine at home through the home gateway', async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({
    installer: true,
    prepare: (database: Database) => {
      prepare(database);
      const draft = database.select().from(machine).where(eq(machine.name, draftName)).get();
      const found = database.select().from(machine).where(eq(machine.name, 'machine-01')).get();
      if (!draft || !found) throw new Error('The sample machines are missing');
      database.update(machine).set({ hosting: 'home' }).where(eq(machine.id, draft.id)).run();
      database
        .update(machineAddress)
        .set({ address: '192.168.1.20', scope: 'lan' })
        .where(eq(machineAddress.machineId, draft.id))
        .run();
      const home = { kind: 'dedicated', hosting: 'home', isHomeGateway: true, alwaysOn: true } as const;
      database
        .update(machine)
        .set({ ...home, locationId: draft.locationId })
        .where(eq(machine.id, found.id))
        .run();
      const host = '100.64.0.77';
      const tailnet = { family: 'ipv4', scope: 'tailnet', source: 'detected', firstSeenAt: new Date() } as const;
      database
        .insert(machineAddress)
        .values({ machineId: found.id, address: host, ...tailnet })
        .run();
      const way = { machineId: found.id, host, port: 5822, username: 'alex' };
      saveAccess(database, way, { method: 'fleet_key', status: 'working', hostKey: otherHostKey });
    },
  });
  await openSetup(page, fleet);
  await expect(page.getByText('through your home gateway machine-01')).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-behind-gateway');
  await page.getByLabel('Password', { exact: true }).fill(password);
  await button(page, 'Continue').click();
  await expect(page.getByText('Connecting to 192.168.1.20 on port 22')).toBeVisible(jobTime);
  await work(fleet.dataDirectory, {
    read_host_key: () => {
      throw new StepFailure('The home gateway machine-01 does not answer over Tailscale', 'gateway_unavailable');
    },
  });
  await expect(page.getByText('The home gateway machine-01 does not answer over Tailscale')).toBeVisible(jobTime);
  await expect(button(page, 'Try again')).toBeVisible();
  await expect(button(page, 'Connect without SSH')).toHaveCount(0);
  await button(page, 'Change the connection').click();
  await button(page, 'SSH does not work on this machine').click();
  await expect(button(page, 'Back')).toBeVisible();
});

test('warns about another fingerprint until it is accepted', async ({ page, startOwnFleet }) => {
  // Goes through the first steps several times.
  test.slow();
  const fleet = await startOwnFleet({ installer: true, prepare });
  await openSetup(page, fleet);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await readFingerprint(page, fleet);
  await expect(page.getByText(changedTitle)).toHaveCount(0);
  await expect(page.getByText(firstContact)).toBeVisible();
  await button(page, 'Continue').click();
  await testLogin(page, fleet);
  // The page that waits for the job has a button with the same name.
  await expect(steps(page)).toHaveCount(14, jobTime);
  await button(page, 'Change the connection').click();
  await readFingerprint(page, fleet, otherHostKey);
  await expect(page.getByText(changedTitle)).toBeVisible();
  await expect(page.getByText('The previous fingerprint was SHA256:')).toBeVisible();
  await takeScreenshot(page, 'set-up-fingerprint-changed');
  // The same answer again is no reason to trust it, also after loading the page again.
  await openPage(page, page.url());
  await page.getByLabel('Password', { exact: true }).fill(password);
  await readFingerprint(page, fleet, otherHostKey);
  await expect(page.getByText(changedTitle)).toBeVisible();
  // Nor is another port, and the form remembers the one that was used last.
  await button(page, 'Back').click();
  await page.getByLabel('SSH port').fill('2222');
  await readFingerprint(page, fleet, otherHostKey);
  await expect(page.getByText(elsewhereTitle)).toBeVisible();
  await expect(page.getByText(`Fleet knows this machine from ${draftAddress}, port 22`)).toBeVisible();
  await expectToFit(page);
  await openPage(page, page.url());
  await expect(page.getByLabel('SSH port')).toHaveValue('2222');
  await page.getByLabel('Password', { exact: true }).fill(password);
  await readFingerprint(page, fleet, otherHostKey);
  await expect(page.getByText(elsewhereTitle)).toBeVisible();
  await button(page, 'I know why it changed').click();
  await testLogin(page, fleet);
  await expect(steps(page)).toHaveCount(14, jobTime);
  await button(page, 'Change the connection').click();
  await readFingerprint(page, fleet, otherHostKey);
  await expect(page.getByText('Fleet has logged in to this machine with this fingerprint before')).toBeVisible();
  await expect(page.getByText(changedTitle)).toHaveCount(0);
  await expect(page.getByText(elsewhereTitle)).toHaveCount(0);
});

test('raises no alarm after a mistyped address was corrected', async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({ installer: true, prepare });
  await openSetup(page, fleet);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await readFingerprint(page, fleet, otherHostKey);
  await button(page, 'Back').click();
  await button(page, 'Use a different address').click();
  const dialog = page.getByRole('dialog', { name: 'Add an address' });
  await dialog.getByLabel('IP address').fill('203.0.113.77');
  await dialog.getByRole('button', { name: 'Add' }).click();
  await expect(dialog).toBeHidden();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await readFingerprint(page, fleet);
  await expect(page.getByText('203.0.113.77 shows this fingerprint')).toBeVisible();
  await expect(page.getByText(firstContact)).toBeVisible();
  await expect(page.getByText(changedTitle)).toHaveCount(0);
  await expect(page.getByText(elsewhereTitle)).toHaveCount(0);
  await expect(button(page, 'Continue')).toBeEnabled();
});

test('asks before a third login after two refused ones', async ({ page, startOwnFleet }) => {
  // Goes through the first steps several times.
  test.slow();
  const fleet = await startOwnFleet({
    installer: true,
    prepare: (database: Database) => {
      prepare(database);
      addCentralMachine(database);
    },
  });
  await openSetup(page, fleet);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await readFingerprint(page, fleet);
  await button(page, 'Continue').click();
  await testLogin(page, fleet, refusePassword);
  await expect(page.getByText('Some providers use a user other than root')).toBeVisible(jobTime);
  await takeScreenshot(page, 'set-up-login-refused');
  await button(page, 'Try again').click();
  await testLogin(page, fleet, refusePassword);
  await expect(page.getByText('The machine refused the password')).toBeVisible(jobTime);

  const question = page.getByRole('dialog', { name: /This machine refused 2 logins/ });
  await button(page, 'Try again').click();
  await expect(question).toBeVisible();
  await takeScreenshot(page, 'set-up-refused');
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect(question).toBeHidden();
  await button(page, 'Try again').click();
  await question.getByRole('button', { name: 'Try anyway' }).click();
  await testLogin(page, fleet, refusePassword);
  await expect(page.getByText('The machine refused the password')).toBeVisible(jobTime);

  // Silence after refused logins can be a ban.
  await button(page, 'Change the connection').click();
  await button(page, 'Continue').click();
  await expect(page.getByText(/^Connecting to/)).toBeVisible();
  await work(fleet.dataDirectory, {
    read_host_key: () => Promise.reject(new StepFailure('Port 22 refused the connection', 'connection_refused')),
  });
  await expect(page.getByText('The machine refused 3 logins just before this')).toBeVisible(jobTime);
  await expect(page.getByText('fail2ban-client set sshd unbanip 192.0.2.10')).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-banned');
});

test('corrects a wrong address while Fleet waits for it, and offers the one of the tailnet', async ({
  page,
  startOwnFleet,
}) => {
  // Goes through the first step several times.
  test.slow();
  const fleet = await startOwnFleet({ installer: true, prepare });
  await openSetup(page, fleet);
  await page.getByLabel('SSH port').fill('2222');
  await page.getByLabel('User', { exact: true }).fill('ubuntu');
  await page.getByLabel('Password', { exact: true }).fill(password);
  await button(page, 'Continue').click();
  await expect(page.getByText(`Connecting to ${draftAddress} on port 2222`)).toBeVisible();
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-waiting');
  await button(page, 'Change the connection').click();

  // The job is stopped, so the next one can start.
  const dialog = page.getByRole('dialog', { name: 'Add an address' });
  const enterAddress = async (address: string) => {
    await button(page, 'Use a different address').click();
    await dialog.getByLabel('IP address').fill(address);
    await dialog.getByRole('button', { name: 'Add' }).click();
  };
  await enterAddress('203.0.113.300');
  await expect(dialog.locator('.ant-form-item-explain-error')).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await enterAddress('10.0.0.7');
  await expect(
    page.getByText("10.0.0.7 is now on the machine's address list, but Fleet cannot reach it"),
  ).toBeVisible();
  await expect(dialog).toBeHidden();
  await enterAddress('203.0.113.99');
  await expect(dialog).toBeHidden();
  await expect(page.getByText('203.0.113.99 (Public)', { exact: true }).locator('visible=true')).toBeVisible();
  // What was filled in before stays.
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue(password);
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-another-address');
  // Added after the last try, so a page that starts again does not go back to the wrong one, and keeps its port and user.
  await page.reload();
  await expect(page.getByText('203.0.113.99 (Public)', { exact: true }).locator('visible=true')).toBeVisible();
  await expect(page.getByLabel('SSH port')).toHaveValue('2222');
  await expect(page.getByLabel('User', { exact: true })).toHaveValue('ubuntu');
  await page.getByLabel('SSH port').fill('22');
  await page.getByLabel('User', { exact: true }).fill('root');
  await page.getByLabel('Password', { exact: true }).fill(password);
  await button(page, 'Continue').click();
  await expect(page.getByText('Connecting to 203.0.113.99 on port 22')).toBeVisible();
  await button(page, 'Stop').click();
  await expect(button(page, 'Stop')).toHaveCount(0);
  await button(page, 'Change the connection').click();

  await enterAddress('100.64.0.7');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('radio', { name: /^With Tailscale SSH/ })).toBeChecked();
  await page.getByRole('combobox', { name: 'Address' }).click();
  await pick(page, `${draftAddress} (Public)`);
  await page.getByRole('radio', { name: 'With a password' }).click();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await button(page, 'Continue').click();
  await expect(page.getByText(`Connecting to ${draftAddress} on port 22`)).toBeVisible();
  await work(fleet.dataDirectory, {
    read_host_key: () => Promise.reject(new StepFailure('Port 22 does not answer', 'no_answer')),
  });
  await expect(page.getByText('The machine also has the Tailscale address 100.64.0.7')).toBeVisible(jobTime);
  await expectToFit(page);
  await takeScreenshot(page, 'set-up-tailnet-offer');
  await button(page, 'Use 100.64.0.7').click();
  await expect(page.getByRole('radio', { name: /^With Tailscale SSH/ })).toBeChecked();
  await page.getByRole('radio', { name: 'With a password' }).click();
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue(password);
  await page.getByRole('radio', { name: /^With Tailscale SSH/ }).click();
  await readFingerprint(page, fleet);
});

test('says why a machine cannot be set up', async ({ page, startOwnFleet }) => {
  await openSetup(page, await startOwnFleet({ installer: true, prepare: addManyMachines }));
  await expect(page.getByText("Fleet's SSH keys are not ready yet")).toBeVisible();
});

test('does not set up the Fleet host', async ({ page }) => {
  await openPage(page, '/');
  await page.getByRole('link', { name: 'atlas', exact: true }).locator('visible=true').click();
  await expect(page.locator('.ant-page-header-heading')).toContainText('atlas');
  await expect(button(page, 'Set up')).toHaveCount(0);
  await openPage(page, `${page.url()}/setup`);
  await expect(page.getByText('This is the Fleet host')).toBeVisible();
  expect((await page.request.get('/machines/00000000-0000-4000-8000-000000000000/setup')).status()).toBe(404);
});

test('follows a job while the browser believes that it is offline', async ({ page, startOwnFleet }) => {
  const fleet = await startOwnFleet({ installer: true, prepare });
  await openSetup(page, fleet);
  // What the browser does when a network interface of the computer goes away. Tailscale can still work then.
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await page.getByLabel('Password', { exact: true }).fill(password);
  await readFingerprint(page, fleet);
});
