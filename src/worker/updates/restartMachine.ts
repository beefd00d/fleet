import { isNotBuilt } from '../notBuilt';

/** A stand-in until the job is built. */
export const restartMachine = { steps: { restart_machine: isNotBuilt } };
