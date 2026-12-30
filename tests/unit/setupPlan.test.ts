import { describe, expect, it } from 'vitest';
import { copyKeyCommand, findWay, joinCommand } from '../../src/components/bootstrap/setupCommands';
import type { Database } from '../../src/server/database/connection';
import { machineAddress } from '../../src/server/database/schema';
import { readSetupPlan, type ConnectedServices } from '../../src/server/jobs/setupPlan';
import { jobStepKeys, type SetupPlan } from '../../src/shared';
import { createDatabase, prepareMachines } from '../testDatabase';

const everything: ConnectedServices = { dns: true, pulse: true, logs: true, dokploy: true };
const nothing: ConnectedServices = { dns: false, pulse: false, logs: false, dokploy: false };
const settings = { baseDomain: 'example.dev', adminUser: 'alex' };

const skippedKeys = (plan: SetupPlan | null) => plan?.steps.filter(({ skipped }) => skipped).map(({ key }) => key);
const effectOf = (plan: SetupPlan | null, wanted: string) => plan?.steps.find(({ key }) => key === wanted)?.effect;

function addPublicAddress(database: Database, machineId: string) {
  const address = { machineId, source: 'entered' as const, scope: 'public' as const, firstSeenAt: new Date() };
  database
    .insert(machineAddress)
    .values([
      { ...address, address: '192.0.2.10', family: 'ipv4', isPrimary: true },
      { ...address, address: '192.0.2.11', family: 'ipv4' },
      { ...address, address: '2001:db8::10', family: 'ipv6', isPrimary: true },
    ])
    .run();
}

describe('readSetupPlan', () => {
  it('names every step, and the values of this machine', async () => {
    const database = await createDatabase();
    const { id } = prepareMachines(database).addMachine({ name: 'atlas', identifier: 'app01.nyc', sequence: 1 });
    addPublicAddress(database, id);
    const plan = readSetupPlan(database, id, { ...settings, services: everything });
    expect(plan?.steps.map(({ key }) => key)).toEqual(jobStepKeys.set_up_machine);
    expect(skippedKeys(plan)).toEqual([]);
    expect(effectOf(plan, 'dns')).toContain('atlas.example.dev at 192.0.2.10 and 2001:db8::10');
    expect(effectOf(plan, 'dns')).toContain('app01.nyc.example.dev');
    expect(effectOf(plan, 'firewall')).toContain('80 and 443');
    expect(effectOf(plan, 'users')).toContain('alex');
  });

  it('skips the steps of services that are not connected', async () => {
    const database = await createDatabase();
    const { id } = prepareMachines(database).addMachine({ name: 'atlas' });
    const plan = readSetupPlan(database, id, { ...settings, services: nothing });
    expect(skippedKeys(plan)).toEqual(['dns', 'pulse', 'logs', 'dokploy']);
  });

  it('skips the names of a machine without a public address', async () => {
    const database = await createDatabase();
    const { id } = prepareMachines(database).addMachine({ name: 'atlas' });
    expect(skippedKeys(readSetupPlan(database, id, { ...settings, services: everything }))).toEqual(['dns']);
  });

  it('publishes nothing at home and leaves SSH open there', async () => {
    const database = await createDatabase();
    const { id } = prepareMachines(database).addMachine({ name: 'atlas', hosting: 'home' });
    addPublicAddress(database, id);
    const plan = readSetupPlan(database, id, { ...settings, services: everything });
    expect(skippedKeys(plan)).toEqual(['dns', 'lockdown']);
    expect(effectOf(plan, 'firewall')).not.toContain('443');
  });

  it('knows no plan for a machine that does not exist', async () => {
    const id = '00000000-0000-4000-8000-000000000000';
    expect(readSetupPlan(await createDatabase(), id, { ...settings, services: everything })).toBeNull();
  });
});

describe('findWay', () => {
  it('prefers the user that was just read, and never one without a fingerprint', () => {
    const way = { host: '192.0.2.10', port: 22, method: 'fleet_key' as const, status: 'untested' as const };
    const access = {
      problem: null,
      refusedLogins: 0,
      publicKeys: null,
      ways: [
        { ...way, username: 'alex', fingerprint: null },
        { ...way, username: 'root', fingerprint: 'old' },
        { ...way, username: 'debian', fingerprint: 'new' },
      ],
    };
    const endpoint = { host: '192.0.2.10', port: 22 };
    expect(findWay(access, { ...endpoint, username: 'debian' })?.fingerprint).toBe('new');
    expect(findWay(access, { ...endpoint, username: 'alex' })?.fingerprint).toBe('old');
    expect(findWay(access, { ...endpoint, port: 23, username: 'root' })).toBeUndefined();
  });
});

describe('the commands to copy', () => {
  it('are the ones of the setup guides', () => {
    expect(copyKeyCommand({ host: '2001:db8::10', port: 2222, username: 'debian' })).toBe(
      'ssh-copy-id -f -i ./fleet.pub -p 2222 debian@2001:db8::10',
    );
    expect(joinCommand('atlas', 'example-key')).toBe(
      'curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up --ssh --hostname=atlas --auth-key=example-key',
    );
  });
});
