import { isNotBuilt } from '../notBuilt';

/** A stand-in until the job is built. */
export const runBenchmark = { steps: { run_benchmark: isNotBuilt } };
