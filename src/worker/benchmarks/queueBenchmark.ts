import { notBuiltTask, type MachineTask } from '../tasks/task';

/** A stand-in until the task is built. */
export const queueBenchmark: MachineTask = notBuiltTask;
