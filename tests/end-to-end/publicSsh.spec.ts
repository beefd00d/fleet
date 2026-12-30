import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { location, machine, machineAddress, role, sshAccess } from '../../src/server/database/schema';
import { saveLockdownState } from '../../src/server/ssh/lockdownState';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  takeScreenshot,
  test,
} from './helpers';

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

test('turns off the first login after a question', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addReadyMachine });
  await openPage(page, address);
  await page.getByRole('link', { name: 'copper', exact: true }).locator('visible=true').click();
  const user = page.getByRole('region', { name: 'The user ubuntu' });
  await expect(user).toContainText('sudo usermod --lock --expiredate 1 --shell /usr/sbin/nologin ubuntu');
  await expectCardsToHoldTheirContent(page);
  await user.getByRole('button', { name: 'Turn off ubuntu' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Turn off ubuntu' }).click();
  await expect(page).toHaveURL(/\/jobs\//);
  await expect(page.locator('.ant-page-header').getByText('Turn off the first login')).toBeVisible();
});

test('gives the command for the machine that Fleet runs on', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ installer: true });
  await openPage(page, address);
  await page.getByRole('link', { name: 'Continue' }).click();
  await page.getByTestId('central_machine').getByRole('button', { name: 'Register' }).click();
  await expect(page.getByText('Registered as atlas')).toBeVisible();
  await openPage(page, address);
  await page.getByRole('link', { name: 'atlas', exact: true }).locator('visible=true').click();
  const section = page.getByRole('region', { name: 'Public SSH' });
  await expect(section).toContainText('./bootstrap/install.sh --lockdown atlas');
  await expect(section.getByRole('button', { name: 'Close public SSH' })).toHaveCount(0);
  await takeScreenshot(page, 'public-ssh-central');
});
