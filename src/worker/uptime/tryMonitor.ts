import { isNotBuilt } from '../notBuilt';

/** A stand-in until the job is built. */
export const tryMonitor = { steps: { try_monitor: isNotBuilt } };
