import { notBuiltTask, type FleetTask } from '../tasks/task';

/** A stand-in until the task is built. */
export const findSilentMachines: FleetTask = notBuiltTask;
