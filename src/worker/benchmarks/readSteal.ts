import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { saveCpuTime, type CpuTime } from '../../server/benchmarks/steal';
import { machine } from '../../server/database/schema';
import { alwaysSkippedReasons } from '../../server/schedules/alwaysSkipped';
import { canLogInAlone, findWayIn } from '../../server/ssh/access';
import { loginWithFleetKey } from '../setUpMachine/login';
import { runSsh, writeKnownSshFiles } from '../ssh';
import type { MachineTask } from '../tasks/task';

const readCommand = "grep -E '^(cpu|btime) ' /proc/stat";
const readMilliseconds = 30_000;
/** user, nice, system, idle, iowait, irq, softirq and steal. What follows is part of user and nice already. */
const countedFields = 8;
const stealField = 7;

/** Undefined for an answer in another form. */
export function readCpuTime(output: string): CpuTime | undefined {
  const fieldsOf = (name: string) =>
    output
      .split('\n')
      .find((line) => line.startsWith(`${name} `))
      ?.trim()
      .split(/\s+/)
      .slice(1)
      .map(Number);
  const fields = fieldsOf('cpu')?.slice(0, countedFields);
  const startedAt = fieldsOf('btime')?.[0];
  const steal = fields?.[stealField];
  if (!fields || steal === undefined || startedAt === undefined) return undefined;
  const total = fields.reduce((sum, value) => sum + value, 0);
  return [total, steal, startedAt].every((value) => Number.isSafeInteger(value) && value >= 0)
    ? { total, steal, startedAt }
    : undefined;
}

/** The counters of the kernel once a day, from which the average steal of a whole day comes. */
export const readSteal: MachineTask = async ({ database, settings, signal, machineId }) => {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target || target.isCentral) return { skipped: alwaysSkippedReasons.steal.fleetHost };
  const access = findWayIn(database, machineId, settings.FLEET_ADMIN_USER);
  if (!access?.hostKey || !canLogInAlone(database, machineId, settings.FLEET_ADMIN_USER)) {
    return { skipped: 'Fleet has no working login there' };
  }
  const directory = mkdtempSync(join(tmpdir(), 'fleet-read-'));
  try {
    const files = writeKnownSshFiles({ directory, settings, protectSecret: () => undefined }, access);
    const { output } = await runSsh({ directory, signal }, access, files, {
      command: readCommand,
      loginWith: loginWithFleetKey,
      timeoutMilliseconds: readMilliseconds,
    });
    const time = readCpuTime(output);
    if (!time) throw new Error(`${target.name}: no CPU data received`);
    database.transaction((transaction) => saveCpuTime(transaction, machineId, time), { behavior: 'immediate' });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  return undefined;
};
