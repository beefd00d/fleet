import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { location, machine, machineAddress, role, sshAccess } from '../../src/server/database/schema';
import { saveLockdownState } from '../../src/server/ssh/lockdownState';
import { jobStepKeys } from '../../src/shared';
import { succeeded, type Step } from '../../src/worker/jobContext';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  openTab,
  takeScreenshot,
  test,
} from './helpers';
import { work } from './playWorker';

const hostKey = 'ssh-ed25519 AAAAexample';

function addReadyMachine(database: Database) {
  const [primaryRole] = database.select().from(role).where(eq(role.code, 'app')).all();
  const [place] = database.select().from(location).where(eq(location.code, 'nyc')).all();
  if (!primaryRole || !place) throw new Error('The first roles and locations are missing');
  const { id: machineId } = database
    .insert(machine)
    .values({ name: 'copper', kind: 'vps', lifecycle: 'active', primaryRoleId: primaryRole.id, locationId: place.id })
    .returning()
    .get();
  const seen = { firstSeenAt: new Date(), source: 'detected', isPrimary: true } as const;
  database
    .insert(machineAddress)
    .values([
      { ...seen, machineId, address: '192.0.2.20', family: 'ipv4', scope: 'public' },
      { ...seen, machineId, address: '100.64.0.20', family: 'ipv4', scope: 'tailnet' },
    ])
    .run();
  const way = { machineId, method: 'fleet_key', status: 'working', hostKey } as const;
  database
    .insert(sshAccess)
    .values([
      { ...way, host: '192.0.2.20', port: 22, username: 'ubuntu' },
      { ...way, host: '100.64.0.20', port: 5822, username: 'alex' },
    ])
    .run();
  saveLockdownState(database, machineId, { isLockedDown: false, since: null });
}

test('says what closing public SSH means, and starts it', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addReadyMachine });
  await openPage(page, address);
  await page.getByRole('link', { name: 'copper', exact: true }).locator('visible=true').click();
  const section = page.getByRole('region', { name: 'Public SSH' });
  await expect(section).toContainText('open to the internet');
  await takeScreenshot(page, 'public-ssh-open');
  await section.getByRole('button', { name: 'Close public SSH' }).click();
  const review = section.getByRole('region', { name: 'Before it is closed' });
  await expect(review).toBeFocused();
  await review.getByRole('button', { name: 'Back' }).click();
  const open = section.getByRole('button', { name: 'Close public SSH' });
  await expect(open).toBeFocused();
  await open.click();
  await expect(review).toContainText('ports 22 and 5822 of 192.0.2.20');
  await expect(review.getByRole('region', { name: 'How to get back in' })).toContainText('sudo fleet-restore-ssh');
  await expect(review.getByLabel('Restart the machine once')).not.toBeChecked();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'public-ssh-review');
  await review.getByRole('button', { name: 'Close public SSH' }).click();
  await expect(page).toHaveURL(/\/jobs\//);
  await expect(page.locator('.ant-page-header').getByText('Close public SSH')).toBeVisible();
});

test('says on the Checks tab of a machine whose setup failed that SSH is still open', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet({
    installer: true,
    prepare: (database) => {
      addReadyMachine(database);
      database.update(machine).set({ lifecycle: 'failed' }).run();
    },
  });
  await openPage(page, address);
  await page.getByRole('link', { name: 'copper', exact: true }).locator('visible=true').click();
  await openTab(page, 'Checks');
  const text = page.getByText('The setup of this machine failed');
  await expect(text).toContainText('SSH is open to the internet, on ports 22 and 5822.');
  await expect(page.getByRole('button', { name: 'Set up', exact: true })).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await takeScreenshot(page, 'checks-setup-failed');
  await text.getByRole('link', { name: 'Jobs' }).click();
  await expect(page).toHaveURL(/tab=jobs/);
});

test('shows on the open page of the machine what a job has changed', async ({ page, startOwnFleet }) => {
  const { address, dataDirectory } = await startOwnFleet({ installer: true, prepare: addReadyMachine });
  await openPage(page, address);
  await page.getByRole('link', { name: 'copper', exact: true }).locator('visible=true').click();
  const section = page.getByRole('region', { name: 'Public SSH' });
  await section.getByRole('button', { name: 'Close public SSH' }).click();
  await section
    .getByRole('region', { name: 'Before it is closed' })
    .getByRole('button', { name: 'Close public SSH' })
    .click();
  await expect(page).toHaveURL(/\/jobs\//);
  await page.getByRole('link', { name: 'copper', exact: true }).click();
  await expect(section).toContainText('open to the internet');
  const closeSsh: Step = ({ database, job: { machineId } }) => {
    if (!machineId) throw new Error('The job has no machine');
    saveLockdownState(database, machineId, { isLockedDown: true, since: new Date().toISOString() });
    return Promise.resolve(succeeded);
  };
  await work(dataDirectory, Object.fromEntries(jobStepKeys.lock_down_machine.map((key) => [key, closeSsh])));
  await expect(section).not.toContainText('open to the internet');
});

test('keeps SSH open from the home network, and refuses while that is not known', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({
    installer: true,
    prepare: (database) => {
      addReadyMachine(database);
      const [target] = database
        .update(machine)
        .set({ hosting: 'home', kind: 'dedicated' })
        .where(eq(machine.name, 'copper'))
        .returning()
        .all();
      database.delete(machineAddress).where(eq(machineAddress.address, '192.0.2.20')).run();
      const seen = { machineId: target?.id ?? '', firstSeenAt: new Date(), source: 'detected', prefix: 24 } as const;
      // In two networks, and nothing says which of them is the home network.
      database
        .insert(machineAddress)
        .values([
          { ...seen, address: '192.168.1.77', family: 'ipv4', scope: 'lan' },
          { ...seen, address: '192.168.122.1', family: 'ipv4', scope: 'lan' },
        ])
        .run();
    },
  });
  await openPage(page, address);
  await page.getByRole('link', { name: 'copper', exact: true }).locator('visible=true').click();
  const section = page.getByRole('region', { name: 'Public SSH' });
  await expect(section).toContainText('Fleet does not know the home network of this machine');
  await expect(section.getByRole('button', { name: 'Close public SSH' })).toHaveCount(0);
  await takeScreenshot(page, 'public-ssh-home-unknown');

  await openTab(page, 'Addresses');
  await page
    .getByRole('listitem')
    .filter({ hasText: '192.168.1.77' })
    .getByRole('button', { name: 'Make primary' })
    .click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Make primary' }).click();
  await expect(page.getByRole('listitem').filter({ hasText: '192.168.1.77' }).getByText('Primary')).toBeVisible();
  await openTab(page, 'Overview');
  await section.getByRole('button', { name: 'Close public SSH' }).click();
  const review = section.getByRole('region', { name: 'Before it is closed' });
  await expect(review).toContainText('192.168.1.0/24. SSH on port 5822 stays open from there');
  await expect(review.getByRole('region', { name: 'How to get back in' })).toContainText(
    'ssh -p 5822 alex@192.168.1.77',
  );
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'public-ssh-home-review');
  await review.getByRole('button', { name: 'Close public SSH' }).click();
  await expect(page).toHaveURL(/\/jobs\//);
});

test('turns off the first login after a question', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addReadyMachine });
  await openPage(page, address);
  await page.getByRole('link', { name: 'copper', exact: true }).locator('visible=true').click();
  const user = page.getByRole('region', { name: 'The user ubuntu' });
  await expect(user).toContainText('sudo usermod --lock --expiredate 1 --shell /usr/sbin/nologin ubuntu');
  await expect(user).toContainText('sudo loginctl disable-linger ubuntu; sudo loginctl terminate-user ubuntu');
  await expectCardsToHoldTheirContent(page);
  await user.getByRole('button', { name: 'Turn off ubuntu' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Turn off ubuntu' }).click();
  await expect(page).toHaveURL(/\/jobs\//);
  await expect(page.locator('.ant-page-header').getByText('Turn off the initial user')).toBeVisible();
});

test('gives the command for the Fleet host', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true });
  await openPage(page, address);
  await page.getByRole('link', { name: 'Fleet host' }).click();
  await page.getByTestId('central_machine').getByRole('button', { name: 'Register' }).click();
  await expect(page.getByText('Registered as atlas')).toBeVisible();
  await openPage(page, address);
  await page.getByRole('link', { name: 'atlas', exact: true }).locator('visible=true').click();
  const section = page.getByRole('region', { name: 'Public SSH' });
  await expect(section).toContainText('./bootstrap/install.sh --lockdown atlas');
  await expect(section.getByRole('button', { name: 'Close public SSH' })).toHaveCount(0);
  await takeScreenshot(page, 'public-ssh-central');
});
