import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { machine, machineAddress } from '../../src/server/database/schema';
import { readSetupPlan, type PlanSettings } from '../../src/server/jobs/setupPlan';
import { parseWorkerSettings } from '../../src/server/settings';
import { findSetupProblem } from '../../src/server/ssh/access';
import { jobStepKeys } from '../../src/shared';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

let database: Database;
let settings: PlanSettings;
let machineId: string;
let prepared: ReturnType<typeof prepareMachines>;
beforeEach(async () => {
  database = await createDatabase();
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
    FLEET_BASE_DOMAIN: 'example.dev',
    FLEET_ADMIN_USER: 'alex',
  });
  prepared = prepareMachines(database);
  machineId = prepared.addMachine({
    name: 'atlas',
    identifier: 'app01.nyc',
    sequence: 1,
    lifecycle: 'draft',
  }).id;
});

const readStep = (key: string) => readSetupPlan(database, machineId, settings)?.steps.find((step) => step.key === key);

describe('findSetupProblem', () => {
  it('refuses a TrueNAS system by its main role, and kinds without a system of their own', () => {
    const values = { name: 'copper', sequence: 2, lifecycle: 'draft' } as const;
    const find = (id: string) => findSetupProblem(database, id, { ...settings, FLEET_ADMIN_SSH_KEYS: [] });
    expect(find(prepared.addNode({ ...values, identifier: 'pve02.nyc' }).id)).toContain('does not have the settings');
    const trueNas = { name: 'harbor', sequence: 1, lifecycle: 'draft', primaryRoleId: prepared.trueNas.id } as const;
    expect(find(prepared.addMachine({ ...trueNas, identifier: 'nas01.nyc' }).id)).toBe(
      'Fleet sets up a TrueNAS system only with a temporary key, on its TrueNAS tab',
    );
    expect(find(machineId)).toContain('does not have the settings');
    database.update(machine).set({ kind: 'sftp' }).where(eq(machine.id, machineId)).run();
    expect(find(machineId)).toBe('SFTP storage is only a login, so there is nothing to set up');
  });
});

// That the job skips the same steps for the same reasons is tested in `setUpMachine.test.ts`.
describe('readSetupPlan', () => {
  it('lists every step in order, and nothing for an unknown machine', () => {
    const plan = readSetupPlan(database, machineId, settings);
    expect(plan?.steps.map(({ key }) => key)).toEqual(jobStepKeys.set_up_machine);
    expect(plan?.steps.every(({ effect }) => effect.length > 0)).toBe(true);
    expect(readSetupPlan(database, crypto.randomUUID(), settings)).toBeNull();
  });

  it('names what the machine gets', () => {
    expect(readStep('users')?.effect).toContain('alex');
    expect(readStep('firewall')?.effect).toContain('80 and 443');
    expect(readStep('firewall')?.effect).not.toContain('home');
    expect(readStep('dns')?.effect).toContain('app01.nyc.example.dev');
    expect(readStep('dns')?.effect).toContain('the public address that Fleet finds');
  });

  it('gives a machine at home no public name and no web ports', () => {
    database.update(machine).set({ hosting: 'home' }).where(eq(machine.id, machineId)).run();
    expect(readStep('dns')?.skipped).toContain('at home');
    expect(readStep('lockdown')?.skipped).toContain('at home');
    expect(readStep('firewall')?.effect).not.toContain('443');
    expect(readStep('firewall')?.effect).toContain('SSH from the home network that Fleet finds on the machine');
    database
      .insert(machineAddress)
      .values({
        machineId,
        address: '192.168.1.77',
        prefix: 24,
        family: 'ipv4',
        scope: 'lan',
        source: 'detected',
        firstSeenAt: new Date(),
      })
      .run();
    expect(readStep('firewall')?.effect).toContain('SSH from the home network 192.168.1.0/24 also stays open');
  });

  it('says where to enter the client of Tailscale, and uses the one of the installer', () => {
    expect(readStep('tailscale')?.skipped).toContain('Settings > Integrations');
    expect(readStep('verify_tailnet')?.skipped).toContain('Tailscale is not set up');
    expect(readStep('lockdown')?.skipped).toContain('the only way in');
    settings = { ...settings, FLEET_TAILSCALE_CLIENT_ID: 'client', FLEET_TAILSCALE_CLIENT_SECRET: 'secret' };
    expect(readStep('tailscale')?.skipped).toBeNull();
    expect(readStep('verify_tailnet')?.skipped).toBeNull();
    expect(readStep('lockdown')?.skipped).toBeNull();
    expect(readSetupPlan(database, machineId, settings)?.permanent.join()).toContain('public SSH is closed');
  });

  it('describes the own steps of a Proxmox node, and leaves the ways in open when nothing else is sure', () => {
    machineId = prepared.addNode({ name: 'copper', identifier: 'pve01.nyc', sequence: 1, lifecycle: 'draft' }).id;
    settings = { ...settings, FLEET_TAILSCALE_CLIENT_ID: 'client', FLEET_TAILSCALE_CLIENT_SECRET: 'secret' };
    const plan = readSetupPlan(database, machineId, settings);
    expect(plan?.steps.map(({ key }) => key)).toEqual(jobStepKeys.set_up_proxmox_node);
    expect(plan?.warning).toContain('does not update Proxmox, restart the node or touch a guest');
    expect(plan?.permanent.join()).toContain("only over Tailscale or through the provider's console");
    expect(readStep('proxmox_firewall')).toMatchObject({ skipped: null });
    expect(readStep('proxmox_firewall')?.effect).not.toContain('home network');
    database.update(machine).set({ hosting: 'home' }).where(eq(machine.id, machineId)).run();
    expect(readStep('proxmox_firewall')).toMatchObject({ skipped: null });
    expect(readStep('proxmox_firewall')?.effect).toContain('SSH from the home network');
    expect(readSetupPlan(database, machineId, settings)?.permanent.join()).toContain(
      'from the home network or at the node',
    );

    settings = { ...settings, FLEET_TAILSCALE_CLIENT_ID: undefined, FLEET_TAILSCALE_CLIENT_SECRET: undefined };
    expect(readStep('proxmox_firewall')?.skipped).toContain('no port of the node is closed');
    expect(readStep('proxmox_ssh')?.skipped).toContain('passwords stay on');
    expect(readSetupPlan(database, machineId, settings)?.permanent.join()).not.toContain('only over Tailscale');
  });
});
