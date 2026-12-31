import type { Database } from '../server/database/connection';
import type { Job } from '../server/jobs/claimJob';
import type { WorkerSettings } from '../server/settings';
import type { FailureReason, StepResult } from '../shared';

/** What the steps of a job work with. */
export interface JobContext {
  database: Database;
  settings: WorkerSettings;
  job: Job;
  /** Aborted when the owner cancels the job or the worker stops. */
  signal: AbortSignal;
  /** Only this job and only Fleet can read it. In memory on the central machine, and removed when the job ends. */
  directory: string;
  /** When this step began. Stays the same while it looks again and again. */
  startedAt: Date;
  /** The step has returned `lookAgainIn` before, and this is the next time. */
  isLookingAgain: boolean;
  /** Adds a line to the output of the step. Known secrets are hidden. */
  log: (text: string) => void;
  /** Call it before a secret is used, so that it never reaches the output. */
  protectSecret: (secret: string) => void;
  /** All that were protected. Text that is saved outside the output has to be cleaned of them. */
  secrets: ReadonlySet<string>;
}

/** One step. Must be safe to run again, and end soon after the signal. Throws a `StepFailure` when it failed. */
export type Step = (context: JobContext) => Promise<StepResult>;

/** A failure that says in a sentence for the owner what went wrong. Any other error is shown as an unexpected one. */
export class StepFailure extends Error {
  /** `reason` is for the page, which gives advice for it. */
  constructor(
    message: string,
    readonly reason?: FailureReason,
  ) {
    super(message);
  }
}

export const succeeded: StepResult = { status: 'succeeded' };
export const succeededWith = (note: string): StepResult => ({ status: 'succeeded', note });
export const skipped = (note: string): StepResult => ({ status: 'skipped', note });
export const lookAgainIn = (milliseconds: number, note: string): StepResult => ({
  status: 'waiting',
  note,
  until: new Date(Date.now() + milliseconds),
});
/** The same at once, before all other jobs that wait. */
export const lookAgainFirst = (note: string): StepResult => ({ status: 'waiting', note, until: new Date(0) });
