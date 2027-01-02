import { z } from 'zod';
import { idSchema } from './formats';
import type { JobState } from './jobs';

/** How much the worker does at the same time. `docs/architecture.md` says what the bounds come from. */
export const workLimitBounds = {
  machinesAtOnce: { lowest: 1, highest: 10, first: 4 },
  jobsAtOnce: { lowest: 2, highest: 4, first: 3 },
} as const;

const limitSchema = ({ lowest, highest }: { lowest: number; highest: number }) =>
  z
    .number('Enter a whole number')
    .int('Enter a whole number')
    .min(lowest, `Enter a number from ${lowest} to ${highest}`)
    .max(highest, `Enter a number from ${lowest} to ${highest}`);

export const workLimitsSchema = z.object({
  /** Machines on which a scheduled task works. */
  machinesAtOnce: limitSchema(workLimitBounds.machinesAtOnce),
  jobsAtOnce: limitSchema(workLimitBounds.jobsAtOnce),
});
export type WorkLimits = z.infer<typeof workLimitsSchema>;

/** Why a scheduled task did not start when it was due. */
export const waitReasons = ['limit', 'job', 'other_run', 'window', 'fleet'] as const;
export type WaitReason = (typeof waitReasons)[number];

/** One login to a machine, in milliseconds. Never anything that the machine wrote. */
export interface MachineRead {
  machineId: string;
  /** Until the first output, so with sudo and the start of the shell. */
  login: number;
  /** Null when the login did not get that far. */
  program: number | null;
  /** Null when nothing was saved. */
  save: number | null;
  answerBytes: number;
}

/** In `schedule_run.timings`. The start and the end of the run have columns of their own. */
export interface RunTimings {
  /** In milliseconds, all of it. Missing in runs of older versions. */
  waited?: number;
  /** The part of each reason, without what is too short to say something. */
  waits?: Partial<Record<WaitReason, number>>;
  reads?: MachineRead[];
  /** Fleet was stopped during the run, so its end says nothing about how long it takes. */
  isCutOff?: true;
}

/** How many runs took about as long: the number of the bucket and the count. See `durationBuckets.ts`. */
export type DurationBuckets = { [bucket: string]: number };

export const diagnosticViews = ['tasks', 'jobs', 'steps'] as const;
export type DiagnosticView = (typeof diagnosticViews)[number];

/** In days. Runs of scheduled tasks are kept for 90, so a longer one would show less than it says. */
export const diagnosticPeriods = { day: 1, week: 7, month: 30, quarter: 90 } as const;
export type DiagnosticPeriod = keyof typeof diagnosticPeriods;
const periodSchema = z.enum(['day', 'week', 'month', 'quarter']);

/** In place of the ID of a machine, for work that belongs to none. */
export const fleetItself = 'fleet';
const machineFilterSchema = z.union([z.literal(fleetItself), idSchema]);
const longestKey = 100;
const keySchema = z.string().max(longestKey);

export const diagnosticsRequestSchema = z.object({
  view: z.enum(diagnosticViews),
  period: periodSchema,
  /** One row for each machine, and not one for all of them. */
  perMachine: z.boolean(),
  machine: machineFilterSchema.nullable(),
  /** A task or a type of job. */
  work: keySchema.nullable(),
});
export type DiagnosticsRequest = z.infer<typeof diagnosticsRequestSchema>;

export const runsRequestSchema = diagnosticsRequestSchema.omit({ perMachine: true }).extend({
  work: keySchema,
  /** Only for the view of the steps. */
  step: keySchema.nullable(),
  order: z.enum(['newest', 'slowest']),
  page: z.number().int().min(1),
});
export type RunsRequest = z.infer<typeof runsRequestSchema>;

/** In milliseconds. */
export interface Spread {
  median: number;
  percentile95: number;
  slowest: number;
}

/** One task, type of job or step, for one machine or for all. */
export interface DiagnosticsRow {
  id: string;
  work: string;
  step: string | null;
  title: string;
  /** Of the job, for a step. */
  jobTitle: string | null;
  /** Null when the row is for all machines. */
  machine: { id: string; name: string } | null;
  runs: number;
  failed: number;
  duration: Spread | null;
  /** The sum of the durations, without jobs that paused. Null when there is no other. */
  totalTime: number | null;
  waiting: Spread | null;
  /** In milliseconds since 1970, for sorting. */
  lastAt: number;
  lastText: string;
  lastState: JobState | 'skipped';
  /** A poll, of which Fleet keeps only the sums of each hour. Its median and 95% are approximate, and its waits are not known. */
  isPoll: boolean;
}

export interface DiagnosticsRun {
  id: string;
  jobId: string | null;
  machineName: string | null;
  startedText: string;
  state: DiagnosticsRow['lastState'];
  note: string | null;
  duration: number | null;
  waiting: number | null;
  waits: { reason: WaitReason; milliseconds: number }[];
  reads: (Omit<MachineRead, 'machineId'> & { machineName: string })[];
}

export const runsOnPage = 20;
