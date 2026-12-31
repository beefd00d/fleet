import { beforeEach, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { schedule, snapshot, sshAccess, updateState } from '../../src/server/database/schema';
import { listSchedules } from '../../src/server/schedules/listSchedules';
import { listMachines } from '../../src/server/machines/listMachines';
import { describeUnapplied } from '../../src/server/updatesOfMachines/automaticUpdates';
import { listMachineUpdates } from '../../src/server/updatesOfMachines/listMachineUpdates';
import { canLogInAlone, listMachinesWithLogin } from '../../src/server/ssh/access';
import type { TrueNasData } from '../../src/shared';
import { createDatabase, prepareMachines } from '../testDatabase';

const settings = {
  FLEET_ADMIN_USER: 'alex',
  FLEET_ADMIN_SSH_KEYS: [],
  FLEET_DATA_DIRECTORY: '',
  FLEET_TIMEZONE: 'America/Chicago',
};

let database: Database;
let machines: ReturnType<typeof prepareMachines>;
beforeEach(async () => {
  vi.stubEnv('FLEET_OWNER_LOGINS', 'owner@example.dev');
  vi.stubEnv('FLEET_ADMIN_USER', settings.FLEET_ADMIN_USER);
  vi.stubEnv('FLEET_TIMEZONE', settings.FLEET_TIMEZONE);
  database = await createDatabase();
  machines = prepareMachines(database);
});

const trueNasData: TrueNasData = {
  version: '25.10.1',
  cpuModel: null,
  threads: 8,
  startedAt: null,
  cpuPercent: 7,
  memoryTotalBytes: 1000,
  memoryUsedBytes: 750,
  cacheBytes: null,
  pools: [],
  disks: [],
  alerts: [],
  replications: [],
  stoppedServices: [],
  apps: [],
  virtualMachines: [],
  update: { newVersion: '25.10.2', problem: null },
  canChange: false,
  notRead: [],
};

/** Those that Fleet does not update: Proxmox nodes, and machines that it only watches or records. */
function addOtherMachines(number: number) {
  const values = { lifecycle: 'active', manageLevel: 'manage' } as const;
  machines.addNode({ ...values, name: `node-${number}` });
  machines.addMachine({ ...values, name: `watched-${number}`, manageLevel: 'monitor' });
  machines.addMachine({ ...values, name: `recorded-${number}`, manageLevel: 'record' });
}

/** Each second one with a schedule of its own, and each fourth one a TrueNAS system. */
function addMachines(first: number, end: number) {
  for (let number = first; number < end; number++) {
    if (number % 10 === 0) addOtherMachines(number);
    const isTrueNas = number % 4 === 0;
    const { id: machineId } = machines.addMachine({
      name: `machine-${number}`,
      lifecycle: 'active',
      manageLevel: 'manage',
      ...(isTrueNas && { kind: 'dedicated', primaryRoleId: machines.trueNas.id }),
    });
    const wayIn = { host: '100.64.0.9', port: 5822, username: 'alex', hostKey: 'ssh-ed25519 AAAAexample' };
    database
      .insert(sshAccess)
      .values({ machineId, method: 'fleet_key', status: 'working', ...wayIn })
      .run();
    database.insert(updateState).values({ machineId, securityCount: 1, otherCount: 2, checkedAt: new Date() }).run();
    if (number % 2 === 0) {
      const timing = { taskKey: 'automatic_updates', cronExpression: '30 3 * * *', enabled: true } as const;
      database
        .insert(schedule)
        .values({ machineId, ...timing })
        .run();
    }
    if (isTrueNas) {
      const payload = { data: trueNasData, problem: null };
      database.insert(snapshot).values({ machineId, integration: 'truenas', payload, fetchedAt: new Date() }).run();
    }
  }
}

function countQueries(read: () => unknown) {
  const prepare = vi.spyOn(database.$client, 'prepare');
  read();
  const count = prepare.mock.calls.length;
  prepare.mockRestore();
  return count;
}

it.each([
  { page: 'the list of the dashboard', read: () => listMachines(database) },
  { page: 'the list of the page Updates', read: () => listMachineUpdates(database, settings) },
  { page: 'all schedules', read: () => listSchedules(database) },
  { page: 'who follows the default schedule', read: () => describeUnapplied(database, null) },
])('reads $page with as many queries for 100 machines as for 10', ({ read }) => {
  addMachines(0, 10);
  const forTen = countQueries(read);
  addMachines(10, 100);
  const forHundred = countQueries(read);
  expect(forTen).toBeGreaterThan(0);
  expect(forHundred).toBe(forTen);
});

it('reads the TrueNAS systems and the schedules in the count above', () => {
  addMachines(0, 100);
  const rows = listMachineUpdates(database, settings).machines;
  expect(rows).toHaveLength(130);
  expect(rows.filter(({ trueNas }) => trueNas)).toHaveLength(25);
  expect(rows.filter(({ automaticIsOn }) => automaticIsOn)).toHaveLength(75);
});

it('chooses the same of two equal logins for one machine and for all', () => {
  const { id: machineId } = machines.addMachine({ name: 'atlas' });
  const wayIn = { machineId, host: '100.64.0.9', username: 'alex', hostKey: 'ssh-ed25519 AAAAexample' };
  const updatedAt = new Date();
  // Only on the first port is the user root without a password.
  for (const port of [5822, 22]) {
    database
      .insert(sshAccess)
      .values({ ...wayIn, port, method: 'fleet_key', status: 'working', updatedAt })
      .run();
  }
  const isListed = listMachinesWithLogin(database, settings.FLEET_ADMIN_USER).has(machineId);
  expect(isListed).toBe(canLogInAlone(database, machineId, settings.FLEET_ADMIN_USER));
});
