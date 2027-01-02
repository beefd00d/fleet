import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { chooseOutsideMachine, readOutsideMachine } from '../../src/server/checks/outsideMachine';
import type { Database } from '../../src/server/database/connection';
import { machine, machineAddress, sshAccess } from '../../src/server/database/schema';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import { lookFromOutside } from '../../src/worker/checks/lookFromOutside';
import { quickCheck } from '../../src/worker/tasks/quickCheck';
import { readMachineChecks } from '../../src/server/checks/readChecks';
import * as ssh from '../../src/worker/ssh';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

vi.mock('../../src/server/formatMoment', () => ({ formatMoment: (moment: Date) => moment.toISOString() }));

const { signal } = new AbortController();
type Machine = typeof machine.$inferSelect;
let database: Database;
let settings: WorkerSettings;
let fakes: string;
let target: Machine;
let helper: Machine;
let central: Machine;
beforeEach(async () => {
  database = await createDatabase();
  fakes = createTemporaryDirectory();
  settings = parseWorkerSettings({
    NODE_ENV: 'production',
    FLEET_DATA_DIRECTORY: join(fakes, 'data'),
    FLEET_SECRET_KEY: 'a'.repeat(64),
    FLEET_ADMIN_USER: 'alex',
  });
  mkdirSync(join(fakes, 'data'));
  await makeMissingFleetKeys(database, settings);
  const { addMachine } = prepareMachines(database);
  const active = { lifecycle: 'active', manageLevel: 'manage' } as const;
  target = addMachine({ ...active, name: 'atlas' });
  helper = addMachine({ ...active, name: 'copper' });
  central = addMachine({ ...active, name: 'cobalt', isCentral: true });
  const common = { scope: 'public', source: 'detected', firstSeenAt: new Date() } as const;
  database
    .insert(machineAddress)
    .values([
      { ...common, machineId: target.id, address: '192.0.2.7', family: 'ipv4' },
      { ...common, machineId: target.id, address: '2001:db8::7', family: 'ipv6' },
      { ...common, machineId: central.id, address: '192.0.2.10', family: 'ipv4' },
    ])
    .run();
  for (const [index, { id }] of [target, helper].entries()) {
    database
      .insert(sshAccess)
      .values({
        machineId: id,
        host: `100.64.0.${index + 7}`,
        port: 5822,
        username: 'alex',
        method: 'fleet_key',
        hostKey: 'ssh-ed25519 AAAAexample',
        status: 'working',
      })
      .run();
  }
  vi.spyOn(ssh, 'probePort').mockResolvedValue('silent');
  vi.spyOn(ssh, 'probeSshBanner').mockResolvedValue(false);
  vi.stubEnv('PATH', `${fakes}:${process.env.PATH ?? ''}`);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Stands in for `ssh`: the program of Fleet arrives and is replaced by this answer. */
function answerWith(script: string) {
  writeFileSync(join(fakes, 'ssh'), `#!/bin/sh\ncat > "${fakes}/input"\n${script}\n`);
  chmodSync(join(fakes, 'ssh'), 0o755);
}
const answerFor = (address: string, port: number, answer: string, isSsh = false) => ({ address, port, answer, isSsh });
const answerAll = (address: string, open: number[]) =>
  answerWith(
    `echo; echo '${JSON.stringify(
      [22, 5822, 80, 443, 3000, 8006].map((port) => answerFor(address, port, open.includes(port) ? 'open' : 'silent')),
    )}'`,
  );
const look = (of: Machine, ports: number[] = []) =>
  lookFromOutside({ database, settings, signal, machineId: of.id }, of, ports);

it('says what it could not try without a machine that looks, and tries the rest', async () => {
  const { answers, notChecked, problems } = await look(target, [8443]);
  expect(answers.map(({ port }) => port).sort((first, second) => first - second)).toEqual([
    22, 80, 443, 3000, 5822, 8006, 8443,
  ]);
  expect(notChecked.join()).toContain('IPv6 2001:db8::7');
  expect(problems).toEqual([]);
  expect((await look(central)).answers).toEqual([]);
});

it('lets the chosen machine try IPv6 and the central machine', async () => {
  expect(chooseOutsideMachine(database, helper.id)).toEqual({ ok: true });
  answerAll('192.0.2.10', [3000]);
  const { answers, notChecked } = await look(central);
  expect(notChecked).toEqual([]);
  expect(answers.filter(({ answer }) => answer === 'open')).toMatchObject([{ address: '192.0.2.10', port: 3000 }]);
  // It cannot look at itself.
  database
    .insert(machineAddress)
    .values({
      machineId: helper.id,
      address: '2001:db8::8',
      family: 'ipv6',
      scope: 'public',
      source: 'detected',
      firstSeenAt: new Date(),
    })
    .run();
  expect((await look(helper)).notChecked.join()).toContain('check itself from outside');
});

it.each([
  ['the login fails', 'echo "Permission denied" >&2; exit 255', 'Permission denied'],
  ['it leaves something out', `echo '[]'`, 'part of the response is missing'],
  [
    'it answers for another address',
    `echo '${JSON.stringify([answerFor('192.0.2.99', 22, 'silent')])}'`,
    'part of the response is missing',
  ],
  ['its answer has another form', 'echo hello', 'no response'],
])('never takes the addresses for closed when %s', async (_, script, problem) => {
  chooseOutsideMachine(database, helper.id);
  answerWith(script);
  const { answers, problems } = await look(central);
  expect(answers).toEqual([]);
  expect(problems.join()).toContain(problem);
});

it('says that it has no route when nothing could be tried', async () => {
  vi.mocked(ssh.probePort).mockResolvedValue('no_route');
  expect((await look(target)).problems.join()).toContain('no route to 192.0.2.7');
});

it('offers no machine that Fleet cannot look from', () => {
  expect(readOutsideMachine(database, 'alex').candidates.map(({ name }) => name)).toEqual(['atlas', 'copper']);
  expect(chooseOutsideMachine(database, central.id)).toMatchObject({ ok: false });
  expect(chooseOutsideMachine(database, helper.id)).toEqual({ ok: true });
  expect(readOutsideMachine(database, 'alex').chosen).toMatchObject({ name: 'copper' });
  expect(chooseOutsideMachine(database, null)).toEqual({ ok: true });
  expect(readOutsideMachine(database, 'alex').chosen).toBeNull();
});

it('checks only SSH and the firewall every hour, also when the machine does not answer', async () => {
  answerWith('echo "no route" >&2; exit 255');
  vi.mocked(ssh.probePort).mockImplementation((_host, port) => Promise.resolve(port === 22 ? 'open' : 'silent'));
  await expect(quickCheck({ database, settings, signal, machineId: target.id })).rejects.toThrow('no route');
  const { checks } = readMachineChecks(database, target.id);
  expect(checks.map(({ key }) => key)).toEqual(['ssh_public_ports', 'firewall_on']);
  expect(checks[0]).toMatchObject({ state: 'changed', severity: 'critical' });
  expect(checks[1]).toMatchObject({ state: 'unknown' });
});
