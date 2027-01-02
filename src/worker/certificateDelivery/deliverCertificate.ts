import type { Step } from '../jobContext';
import { isNotBuilt } from '../notBuilt';

/** A stand-in until the step is built. */
export const deliverCertificate: Step = isNotBuilt;
