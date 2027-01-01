import type { Database } from '../../server/database/connection';
import type { TaskOutcome } from '../../server/schedules/schedules';
import type { WorkerSettings } from '../../server/settings';
import type { MachineRead } from '../../shared';
import type { MachineReading } from '../readMachine/auditAlone';

/** A task of Fleet itself. */
export type FleetTask = (
  database: Database,
  settings: WorkerSettings,
  signal: AbortSignal,
  /** Where it says how long each machine took that it reads. */
  reads: MachineRead[],
) => Promise<TaskOutcome>;

/** A task that runs once for each machine. */
export type MachineTask = (reading: MachineReading) => Promise<TaskOutcome>;

/** For a task whose `isBuilt` in `src/shared/schedules.ts` is false, so nothing starts it. */
export const notBuiltTask = () => Promise.reject(new Error('Fleet cannot do this task yet'));

/** For a task with `isKeptByMachine`, which nothing here starts. */
export const keptByMachine = () => Promise.reject(new Error('The machine starts this by itself'));
