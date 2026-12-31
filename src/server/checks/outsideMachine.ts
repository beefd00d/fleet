import { eq } from 'drizzle-orm';
import { idSchema, type ChangeResult, type OutsideMachineChoice } from '../../shared';
import type { Database, Reader } from '../database/connection';
import { machine, setting } from '../database/schema';
import { listCheckedMachines } from '../machines/checkedMachines';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import { canLogInAlone } from '../ssh/access';

/** The ID of the machine that looks at public addresses where the central machine cannot. */
const settingKey = 'checks_outside_machine';

const nameOf = ({ name }: { name: string | null }) => name ?? 'A machine without a name';

/** Not one at home, whose router and provider decide what gets out, and not the central machine, which is the one to look at. */
const listCandidates = (database: Reader) =>
  listCheckedMachines(database).filter(
    ({ id, isCentral }) =>
      !isCentral &&
      database.select({ hosting: machine.hosting }).from(machine).where(eq(machine.id, id)).get()?.hosting !== 'home',
  );

export const readOutsideMachineId = (database: Reader) => readSavedSetting(database, settingKey, idSchema);

export function readOutsideMachine(database: Reader, adminUser: string | undefined): OutsideMachineChoice {
  const candidates = listCandidates(database);
  const id = readOutsideMachineId(database);
  const chosen = id === null ? undefined : database.select().from(machine).where(eq(machine.id, id)).get();
  const describeProblem = () => {
    if (!chosen) return null;
    if (!candidates.some((candidate) => candidate.id === chosen.id))
      return 'Fleet does not check this machine any more';
    return canLogInAlone(database, chosen.id, adminUser) ? null : 'Fleet has no login that works there';
  };
  return {
    chosen: chosen ? { id: chosen.id, name: nameOf(chosen) } : null,
    problem: describeProblem(),
    candidates: candidates.map((candidate) => ({ id: candidate.id, name: nameOf(candidate) })),
  };
}

export function chooseOutsideMachine(database: Database, machineId: string | null): ChangeResult {
  if (machineId !== null && !listCandidates(database).some(({ id }) => id === machineId)) {
    return { ok: false, problem: 'Fleet does not check this machine, so it cannot look from there' };
  }
  if (machineId === null) database.delete(setting).where(eq(setting.key, settingKey)).run();
  else writeSavedSetting(database, settingKey, machineId);
  return { ok: true };
}
