import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  event,
  job,
  machine,
  machineAddress,
  snapshot,
  sshAccess,
  systemDetails,
  taskRequest,
} from '../../src/server/database/schema';
import { readSavedAudit } from '../../src/server/detection/savedAudit';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import { readAuditCheck, type MachineRead } from '../../src/shared';
import { readMachine } from '../../src/worker/readMachine/readMachine';
import { checksReader } from '../../src/worker/readMachine/readers/checks';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const recorded = readFileSync('tests/recorded/fleetAudit/machine-after-setup.json', 'utf8');
const audit = JSON.stringify({ ...(JSON.parse(recorded) as object), generated_at: new Date().toISOString() });
const { signal } = new AbortController();

let database: Database;
let settings: WorkerSettings;
let fakes: string;
let machineId: string;
beforeEach(async () => {
  database = await createDatabase();
  fakes = createTemporaryDirectory();
  settings = parseWorkerSettings({
    NODE_ENV: 'test',
    FLEET_DATA_DIRECTORY: join(fakes, 'data'),
    FLEET_SECRET_KEY: 'a'.repeat(64),
    FLEET_ADMIN_USER: 'alex',
  });
  mkdirSync(join(fakes, 'data'));
  await makeMissingFleetKeys(database, settings);
  machineId = prepareMachines(database).addMachine({ name: 'atlas', lifecycle: 'active', manageLevel: 'manage' }).id;
  database
    .insert(sshAccess)
    .values({
      machineId,
      host: '100.64.0.9',
      port: 5822,
      username: 'alex',
      method: 'fleet_key',
      hostKey: 'ssh-ed25519 AAAAexample',
      status: 'working',
    })
    .run();
  vi.stubEnv('PATH', `${fakes}:${process.env.PATH ?? ''}`);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Stands in for the program of this name. */
function answerWith(script: string) {
  const file = join(fakes, 'ssh');
  writeFileSync(file, `#!/bin/sh\ncat > "${fakes}/input"\n${script}\n`);
  chmodSync(file, 0o755);
}
const answerWithAudit = (text = audit) => {
  writeFileSync(join(fakes, 'audit.json'), `${text}\n`);
  answerWith(`echo Welcome; cat "${fakes}/audit.json"`);
};
const read = () => readMachine({ database, settings, signal, machineId });
const saved = () => ({
  access: database.select().from(sshAccess).all(),
  audit: database.select().from(snapshot).where(eq(snapshot.integration, 'fleet_audit')).all(),
  details: database.select().from(systemDetails).all(),
  addresses: database.select().from(machineAddress).all(),
  events: database.select().from(event).all(),
  machine: database.select().from(machine).all(),
});

describe('readMachine', () => {
  it('sends its own fleet-audit and saves the whole response with what Fleet takes from it', async () => {
    answerWithAudit();
    const { access } = saved();
    expect(await read()).toBeUndefined();
    expect(readFileSync(join(fakes, 'input'), 'utf8')).toContain('SCRIPT_VERSION = ');
    const found = readSavedAudit(database, machineId);
    expect(found && readAuditCheck(found.audit, 'services.docker')).toMatchObject({ status: 'known' });
    expect(database.select().from(machine).get()).toMatchObject({ os: 'Ubuntu 24.04.5 LTS', specsSource: 'detected' });
    expect(saved().access).toEqual(access);
  });

  it('says how long each part took, and nothing that the machine wrote', async () => {
    writeFileSync(join(fakes, 'audit.json'), audit);
    answerWith(`echo Welcome; sleep 0.3; cat "${fakes}/audit.json"`);
    const reads: MachineRead[] = [];
    await readMachine({ database, settings, signal, machineId, reads });
    expect(reads).toEqual([
      {
        machineId,
        login: expect.any(Number) as number,
        program: expect.any(Number) as number,
        save: expect.any(Number) as number,
        answerBytes: Buffer.byteLength(`Welcome\n${audit}`),
      },
    ]);
    expect(reads[0]?.program).toBeGreaterThanOrEqual(250);

    answerWith('echo "Permission denied" >&2; exit 255');
    await expect(readMachine({ database, settings, signal, machineId, reads })).rejects.toThrow();
    expect(reads[1]).toMatchObject({ program: null, save: null, answerBytes: 0 });
  });

  it.each([
    [
      'the login is refused',
      'echo "alex@100.64.0.9: Permission denied (publickey)." >&2; exit 255',
      'Permission denied',
    ],
    ['the machine does not answer', 'echo "ssh: connect to host: No route to host" >&2; exit 255', 'No route to host'],
    ['the host key is another one', 'echo "Host key verification failed." >&2; exit 255', 'Host key verification'],
    ['the answer is no audit', 'echo "{}"', 'does not recognize'],
  ])('changes nothing that is saved when %s', async (_, script, problem) => {
    answerWithAudit();
    await read();
    const before = saved();
    answerWith(script);
    const fail = vi.spyOn(checksReader, 'fail').mockReturnValue(undefined);
    vi.spyOn(checksReader, 'read');
    await expect(read()).rejects.toThrow(problem);
    expect(saved()).toEqual(before);
    expect(checksReader.read).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledOnce();
  });

  it.each(['running', 'succeeded'] as const)(
    'throws the answer away when a job started meanwhile and is %s',
    async (status) => {
      answerWith(`touch "${fakes}/asked"; while [ ! -e "${fakes}/go" ]; do sleep 0.05; done; echo '${audit}'`);
      const before = saved();
      const reading = read();
      await vi.waitFor(() => expect(existsSync(join(fakes, 'asked'))).toBe(true));
      database.insert(job).values({ type: 'lock_down_machine', machineId, status, startedAt: new Date() }).run();
      writeFileSync(join(fakes, 'go'), '');
      expect(await reading).toMatchObject({ skipped: expect.stringContaining('A job ran') as string });
      expect(saved()).toEqual(before);
      expect(database.select().from(taskRequest).all()).toMatchObject([{ machineId, taskKey: 'full_check' }]);
    },
  );

  it('stops a machine that sends a line without an end, and keeps nothing of it', async () => {
    answerWith('exec tr "\\\\0" x < /dev/zero');
    const before = saved();
    await expect(read()).rejects.toThrow('atlas: The output is too long');
    expect(saved()).toEqual(before);
  });

  it('does not log in to a machine that Fleet no longer checks', async () => {
    answerWithAudit();
    database.update(machine).set({ lifecycle: 'retired' }).run();
    expect(await read()).toMatchObject({ skipped: expect.any(String) as string });
    expect(existsSync(join(fakes, 'input'))).toBe(false);
  });

  it('keeps the audit when a reader fails, but not what that reader changed', async () => {
    answerWithAudit();
    vi.spyOn(checksReader, 'read').mockImplementation((transaction) => {
      transaction.delete(sshAccess).run();
      throw new Error('broken');
    });
    await read();
    expect(readSavedAudit(database, machineId)).not.toBeNull();
    expect(saved().access).toHaveLength(1);
  });

  it('never logs in to the central machine, and takes the file of its timer', async () => {
    answerWith('exit 1');
    database.update(machine).set({ isCentral: true }).where(eq(machine.id, machineId)).run();
    expect(await read()).toMatchObject({ skipped: expect.any(String) as string });
    settings = { ...settings, FLEET_AUDIT_DIRECTORY: fakes };
    writeFileSync(join(fakes, 'latest.json'), audit);
    expect(await read()).toBeUndefined();
    expect(readSavedAudit(database, machineId)?.audit.script_version).toBe('1.6.0');
    expect(existsSync(join(fakes, 'input'))).toBe(false);
  });
});
