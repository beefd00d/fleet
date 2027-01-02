import type { z } from 'zod';
import { diagnosticsRequestSchema, runsRequestSchema, type DiagnosticView } from './diagnostics';

export const graphRequestSchema = diagnosticsRequestSchema.pick({ period: true });
export type GraphRequest = z.infer<typeof graphRequestSchema>;

/** One scheduled task or type of job. */
interface KindOfWork {
  view: Exclude<DiagnosticView, 'steps'>;
  work: string;
  title: string;
}

/** In milliseconds. Of runs that were skipped, cancelled, interrupted or paused, and of those that still go on, nothing is in it. */
export interface TimeSpent {
  runs: number;
  failedRuns: number;
  succeededTime: number;
  failedTime: number;
}

/** In milliseconds, only of runs that succeeded: one that failed after two seconds would make its work look fast. */
export interface TypicalRun extends KindOfWork {
  median: number;
  percentile95: number;
  runs: number;
  /** Of a poll: see `durationBuckets.ts`. */
  isApproximate: boolean;
}

export interface WorkTimes {
  /** All runs of each kind together, the most first. */
  totals: (KindOfWork & TimeSpent)[];
  /** What has no place among `totals`. Null when nothing is left. */
  rest: (TimeSpent & { kinds: number }) | null;
  /** The slowest first. */
  typical: TypicalRun[];
  /** How many kinds have no place among `typical`. */
  fasterKinds: number;
  /** Jobs whose time is not known: see `hasJobPaused`. */
  paused: { title: string; runs: number }[];
  /** Since when polls are counted, when that is within the period. */
  pollsCountedSince: string | null;
}

/** Moments are in milliseconds since 1970. Their texts come from the server, which knows the timezone. */
export interface TimeAxis {
  since: number;
  until: number;
  ticks: {
    at: number;
    label: string;
    /** False for one that a phone has no room for. */
    isMajor: boolean;
  }[];
}

/** The work that shares one of the two limits. */
export interface RunningGroup {
  limit: number;
  /** The most in each part of the period. Null before the first record. */
  running: (number | null)[];
  waiting: (number | null)[];
  /** The mean of each part, beside which a moment at the limit does not look like hours. */
  meanRunning: (number | null)[];
  meanWaiting: (number | null)[];
  highestRunning: number;
  highestWaiting: number;
  /** In milliseconds: how long as many ran as the limit allows, or more. Only since the last change of the limits. */
  timeAtLimit: number;
  /** The same as a part, from 0 to 1, of the time of which there are records, since the last change of the limits. */
  shareAtLimit: number;
  /** The first wait that was measured, when it is within the period. Older versions of Fleet kept none. */
  waitingKnownSince: string | null;
}

export interface RunningAtOnce {
  axis: TimeAxis;
  /** When each part begins. */
  parts: { at: number; text: string }[];
  partMilliseconds: number;
  machines: RunningGroup;
  jobs: RunningGroup;
  /** Jobs of the period that are not counted, because nobody knows when they had a place: see `hasJobPaused`. */
  pausedJobs: number;
  /** The first record, when it is within the period. */
  recordedSince: string | null;
  /** When the owner last changed a limit, when that was within the period. */
  limitsChanged: string | null;
}

export const runPointsRequestSchema = runsRequestSchema.omit({ order: true, page: true });
export type RunPointsRequest = z.infer<typeof runPointsRequestSchema>;

export interface RunPoints {
  axis: TimeAxis;
  /** The oldest first. */
  points: { at: number; text: string; duration: number; hasFailed: boolean; machineName: string | null }[];
  waits: { at: number; text: string; waited: number; machineName: string | null }[];
  /** All runs with a duration, also those that are left out of `points`. */
  measured: number;
  failed: number;
  /** Set when there are too many: then only the slowest run, the slowest failed one and the longest wait of each part of this length are here. */
  partMilliseconds: number | null;
  /** The durations include pauses: see `hasJobPaused`. */
  hasPauses: boolean;
}

export const pollPointsRequestSchema = graphRequestSchema.extend({
  work: diagnosticsRequestSchema.shape.work.unwrap(),
});
export type PollPointsRequest = z.infer<typeof pollPointsRequestSchema>;

/** The runs of a poll over time, as the sums of each part of the period. */
export interface PollPoints {
  axis: TimeAxis;
  /** Without the parts in which it did not run. The oldest first. */
  parts: {
    /** Cut off at the edges of the period. */
    begin: number;
    end: number;
    /** When the part begins. */
    text: string;
    runs: number;
    failed: number;
    /** Of the runs that succeeded, and approximate. Null without any. */
    median: number | null;
    slowestSucceeded: number | null;
    slowestFailed: number | null;
  }[];
  partMilliseconds: number;
}
