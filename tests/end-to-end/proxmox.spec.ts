import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { location, machine, role } from '../../src/server/database/schema';
import { applyDetection } from '../../src/server/detection/applyDetection';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  openPage,
  takeScreenshot,
  test,
} from './helpers';
import { addFleetKeys } from './playWorker';

const gigabyte = 1024 ** 3;
const known = (value: unknown) => ({ status: 'known', value });

function addNode(database: Database) {
  const primaryRole = database.select().from(role).where(eq(role.code, 'pve')).get();
  const place = database.select().from(location).where(eq(location.code, 'nyc')).get();
  const { id: machineId } = database
    .insert(machine)
    .values({ name: 'copper', kind: 'dedicated', primaryRoleId: primaryRole?.id, locationId: place?.id })
    .returning()
    .get();
  const proxmox = {
    node: known({ name: 'copper', version: '9.3.1', in_cluster: false }),
    storage: known([
      { name: 'local', type: 'dir', enabled: true, active: true, size_bytes: 80 * gigabyte, used_bytes: 6 * gigabyte },
    ]),
    guests: known([
      {
        id: 101,
        kind: 'lxc',
        name: 'a-container-with-a-very-long-name.internal.example.dev',
        state: 'running',
        is_template: false,
        cores: 2,
        memory_bytes: 2 * gigabyte,
        disks: [{ name: 'rootfs', size_bytes: 8 * gigabyte }],
        networks: [
          {
            name: 'net0',
            bridge: 'vmbr1',
            complete_families: ['ipv4', 'ipv6'],
            addresses: [{ address: '10.10.10.10', family: 'ipv4', prefix_length: 24, scope: 'private' }],
          },
        ],
      },
    ]),
  };
  const tailscale = { name: known({ full_name: 'copper.example-tailnet.ts.net' }) };
  const audit = { schema_version: 1, sections: { proxmox, tailscale } };
  const result = applyDetection(database, { machineId, audit });
  if (!result.ok) throw new Error(result.problem);
}

test('shows the storage of a Proxmox node, and its guests with their details in place', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet({ installer: true, prepare: addNode });
  await openPage(page, address);
  const guestName = 'a-container-with-a-very-long-name.internal.example.dev';
  await expect(page.getByText(guestName)).toHaveCount(0);
  await page.getByRole('link', { name: 'copper', exact: true }).locator('visible=true').click();

  await expect(page.getByRole('link', { name: 'https://copper.example-tailnet.ts.net:8006' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Storage' })).toContainText('6 of 80 GB used');
  await takeScreenshot(page, 'proxmox-node');

  await page.getByRole('tab', { name: 'Guests' }).click();
  await expect(page).toHaveURL(/tab=guests/);
  const row = page.getByRole('button', { name: guestName });
  await expect(row).toContainText('LXC 101');
  await expect(row).toContainText('running');
  await expect(page.getByText('10.10.10.10')).toHaveCount(0);
  await row.click();
  await expect(page.getByText('10.10.10.10')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy' })).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await takeScreenshot(page, 'proxmox-guests');
});

test('joins a Proxmox node with a command that goes on when the paid package sources refuse it', async ({
  page,
  startOwnFleet,
}) => {
  const prepare = (database: Database) => {
    addNode(database);
    addFleetKeys(database);
    database.update(machine).set({ lifecycle: 'draft' }).run();
  };
  const { address } = await startOwnFleet({ installer: true, prepare });
  await openPage(page, address);
  await page.getByRole('link', { name: 'copper', exact: true }).locator('visible=true').click();
  await page.getByRole('button', { name: 'Set up', exact: true }).click();
  await page.getByRole('button', { name: 'Connect without SSH' }).click();
  await expect(page.getByText(/^On a node without a subscription/)).toBeVisible();
  await page.getByText('The console does not support pasting').click();
  await expect(
    page.getByText('curl -fsSL https://tailscale.com/install.sh | sh || apt-get install -y tailscale', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('tailscale up --hostname=copper --advertise-tags=tag:server', { exact: true }),
  ).toBeVisible();
  await expectNoSidewaysScrolling(page);
});
