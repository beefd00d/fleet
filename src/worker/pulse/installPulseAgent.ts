import { isNotBuilt } from '../notBuilt';

/** A stand-in until the job is built. */
export const installPulseAgent = { steps: { pulse: isNotBuilt } };
