import type { JobStepKey } from './jobs';

/** What setting up one machine will do, for the owner to read before it starts. */
export interface SetupPlanStep {
  key: JobStepKey<'set_up_machine'>;
  title: string;
  /** What happens on this machine. */
  effect: string;
  /** Why the step will be skipped, or null when it runs. */
  skipped: string | null;
}

export interface SetupPlan {
  steps: SetupPlanStep[];
  /** What Fleet has no way to take back. */
  permanent: string[];
}

/** For the command with which a machine joins the tailnet. It works once. Never save, log or cache it. */
export interface JoinKey {
  authKey: string;
  validMinutes: number;
}
