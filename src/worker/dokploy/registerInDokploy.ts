import type { Step } from '../jobContext';
import { isNotBuilt } from '../notBuilt';

/** A stand-in until the step is built. */
export const registerInDokploy: Step = isNotBuilt;
