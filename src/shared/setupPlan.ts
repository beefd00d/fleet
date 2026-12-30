import type { JobStepKey } from './jobs';

/** What setting up one machine will do, for the owner to read before it starts. */
export interface SetupPlanStep {
  key: JobStepKey<'set_up_machine'>;
  title: string;
  /** What happens on this machine. */
  effect: string;
  /** Why the step will be skipped, or null when it runs. The job gives the same reason. */
  skipped: string | null;
}

export interface SetupPlan {
  /** What can go wrong when the machine is in use already. Without it, the review has a text for a server. */
  warning?: string;
  steps: SetupPlanStep[];
  /** What Fleet has no way to take back. */
  permanent: string[];
}

/** For the command with which a machine joins the tailnet. It works once. Never save, log or cache it. */
export interface JoinKey {
  authKey: string;
  validMinutes: number;
}

/** A machine that was found on the tailnet by its name. Its addresses are saved. */
export interface TailnetMachine {
  /** The full name on the tailnet. Tailscale adds a number when an older machine has the name. */
  tailnetName: string;
  /** For `Connection.addressId`. */
  addressId: string;
  address: string;
}
