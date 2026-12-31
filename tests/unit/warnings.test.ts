import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { machine, machineAddress, sshAccess } from '../../src/server/database/schema';
import { listMachines } from '../../src/server/machines/listMachines';
import { recordEvent } from '../../src/server/events/events';
import { saveLockdownState, saveUnfinishedCheck, type NewLockdownState } from '../../src/server/ssh/lockdownState';
import type { SshAccessStatus } from '../../src/shared';
import { createDatabase, prepareMachines } from '../testDatabase';

const closed: NewLockdownState = { isLockedDown: true, since: '2026-12-30T08:10:00Z', hasCheckFinished: true };
const isOpen = { status: 'warning', reasons: ['SSH is open to the internet'] };
const isUnknown = { status: 'unknown', reasons: ['Not monitored yet'] };

let database: Database;
let machines: ReturnType<typeof prepareMachines>;
let machineId: string;

const shown = (id = machineId) => {
  const { status, reasons } = listMachines(database).find((one) => one.id === id) ?? {};
  return { status, reasons };
};
const change = (values: Partial<typeof machine.$inferInsert>) =>
  database.update(machine).set(values).where(eq(machine.id, machineId)).run();

beforeEach(async () => {
  database = await createDatabase();
  machines = prepareMachines(database);
  machineId = machines.addMachine({ name: 'atlas', lifecycle: 'active' }).id;
});

describe('the warning that SSH is open to the internet', () => {
  it('is on the machine that was closed and answers from outside again, and on no other one', () => {
    const other = machines.addMachine({ name: 'copper', lifecycle: 'active' }).id;
    saveLockdownState(database, other, closed);
    saveLockdownState(database, machineId, { ...closed, openPorts: [22, 5822] });
    expect(shown()).toEqual(isOpen);
    expect(shown(other)).toEqual(isUnknown);
  });

  it('is there after a job that failed while SSH answered', () => {
    saveUnfinishedCheck(database, machineId, 'It failed.', { openPorts: [22], hasLoggedIn: false });
    expect(shown()).toEqual(isOpen);
  });

  describe('on a machine that Fleet has closed before', () => {
    beforeEach(() =>
      recordEvent(database, { machineId, type: 'public_ssh_closed', message: 'SSH is closed', actor: 'fleet' }),
    );

    it('is there after an undo, and while the next check has not ended', () => {
      saveLockdownState(database, machineId, { isLockedDown: false, since: null });
      expect(shown()).toEqual(isOpen);
      saveUnfinishedCheck(database, machineId, 'It has not ended.');
      expect(shown()).toEqual(isOpen);
      saveLockdownState(database, machineId, closed);
      expect(shown()).toEqual(isUnknown);
      saveUnfinishedCheck(database, machineId, 'It has not ended.');
      expect(shown()).toEqual(isUnknown);
    });

    it('is not there at home, where the router can still keep the internet away', () => {
      change({ hosting: 'home' });
      saveLockdownState(database, machineId, { isLockedDown: false, since: null });
      expect(shown()).toEqual(isUnknown);
    });
  });

  it('stays when a check starts, until somebody has looked again', () => {
    saveLockdownState(database, machineId, { ...closed, openPorts: [22] });
    saveUnfinishedCheck(database, machineId, 'It has not ended.');
    expect(shown()).toEqual(isOpen);
    // Silence proves nothing when Fleet could not log in either.
    saveUnfinishedCheck(database, machineId, 'It failed.', { openPorts: [], hasLoggedIn: false });
    expect(shown()).toEqual(isOpen);
    saveUnfinishedCheck(database, machineId, 'It failed.', { openPorts: [], hasLoggedIn: true });
    expect(shown()).toEqual(isUnknown);
  });

  it.each<[string, NewLockdownState]>([
    ['was never closed', { isLockedDown: false, since: null }],
    ['is closed', closed],
    ['was not checked to the end', { isLockedDown: true, since: null, failure: 'It failed.' }],
  ])('is not there for a machine that %s', (_, state) => {
    saveLockdownState(database, machineId, state);
    expect(shown()).toEqual(isUnknown);
  });

  it('is not there where the page of the machine says nothing about SSH either', () => {
    const node = machines.addNode({ name: 'copper', lifecycle: 'active' }).id;
    saveLockdownState(database, node, { ...closed, openPorts: [22] });
    saveLockdownState(database, machineId, { ...closed, openPorts: [22] });
    expect(shown(node)).toEqual(isUnknown);
    change({ lifecycle: 'unassigned' });
    expect(shown().status).toBe('unassigned');
    change({ lifecycle: 'active', isCentral: true });
    expect(shown()).toEqual(isUnknown);
  });
});

describe('the warning about another fingerprint', () => {
  const addWay = (host: string, status: SshAccessStatus) =>
    database
      .insert(sshAccess)
      .values({ machineId, host, port: 5822, username: 'alex', method: 'fleet_key', status, hostKey: 'ssh-ed25519 A' })
      .run();
  const addAddress = (address: string, status: 'active' | 'missing') =>
    database
      .insert(machineAddress)
      .values({
        machineId,
        address,
        family: 'ipv4',
        scope: 'public',
        source: 'detected',
        status,
        firstSeenAt: new Date(),
      })
      .run();

  it('is there once, whatever the number of addresses, and beside the other one', () => {
    for (const address of ['192.0.2.10', '192.0.2.11']) {
      addAddress(address, 'active');
      addWay(address, 'host_key_changed');
    }
    const text = 'The fingerprint of its SSH server has changed';
    expect(shown()).toEqual({ status: 'warning', reasons: [text] });
    saveLockdownState(database, machineId, { ...closed, openPorts: [22] });
    expect(shown().reasons).toEqual([...isOpen.reasons, text]);
  });

  it('is not there for an address that the machine no longer has, or a login that failed for another reason', () => {
    addAddress('192.0.2.10', 'missing');
    addWay('192.0.2.10', 'host_key_changed');
    addAddress('192.0.2.11', 'active');
    addWay('192.0.2.11', 'refused');
    expect(shown()).toEqual(isUnknown);
  });
});
