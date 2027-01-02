import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  benchmarkTriggerSchema,
  changePreviewSchema,
  checkRequestSchema,
  failureReasonSchema,
  fingerprintSchema,
  fixedFindingSchema,
  idSchema,
  machineChangeSchema,
  monitorTrySchema,
  serviceCheckSchema,
  setupJobTypes,
  type JobStepKey,
  type JobType,
  trueNasJobSchema,
  updateScopeSchema,
} from '../../shared';
import type { Reader, Transaction } from '../database/connection';
import { job } from '../database/schema';
import { recordsSaveSchema } from '../dns/recordsSave';

const restartMarkSchema = z.object({
  /** In milliseconds since 1970. */
  sentAt: z.number(),
  /** Of the start before the restart. */
  boot: z.string(),
  /** The services and containers that ran before. */
  running: z.array(z.string()),
  /** It answers again after the restart. */
  isBack: z.boolean(),
});
export type RestartMark = z.infer<typeof restartMarkSchema>;

const updateRunStateSchema = z.object({
  scope: updateScopeSchema,
  actor: z.string(),
  /** When Fleet looked at it last, in milliseconds since 1970. */
  lookedAt: z.number(),
  /** In the order in which they are updated. */
  machines: z.array(
    z.object({
      machineId: idSchema,
      name: z.string(),
      state: z.enum(['waiting', 'installing', 'checking', 'done', 'failed']),
      note: z.string().nullable(),
      jobId: idSchema.nullable(),
      /** The findings that were open before and the monitors that were down, so that only new ones count. */
      findings: z.array(z.string()),
      /** Since when it waits for another job, or since when the installation has ended. */
      since: z.number().nullable(),
    }),
  ),
});
export type UpdateRunProgress = z.infer<typeof updateRunStateSchema>;

/** What `job.parameters` holds for every type. The host, port and user are in the row of `ssh_access`. Never a secret. */
export const jobParametersSchema = z.object({
  /** Only for jobs that log in to the machine. */
  accessId: idSchema.optional(),
  /** The one that the owner confirmed for this job. Reading a fingerprint has none. */
  fingerprint: fingerprintSchema.optional(),
  /** A login has worked in this job, and the machine showed `fingerprint`. Stays when the job fails or runs again. */
  hasLoggedIn: z.boolean().optional(),
  /** What reading a fingerprint found, when the machine had another host key before. */
  changedHostKey: z.string().optional(),
  /** The owner allowed a restart when public SSH is closed. */
  mayRestart: z.boolean().optional(),
  /** From where the owner agreed that SSH stays open. Null or missing for a machine that is not at home. */
  homeNetwork: z.cidrv4().nullish(),
  /** The user to turn off. */
  firstLogin: z.string().optional(),
  /** Which updates to install. */
  updateScope: updateScopeSchema.optional(),
  /** The updates of several machines, and how far they are. */
  updateRun: updateRunStateSchema.optional(),
  /** A restart that Fleet starts by itself, and until when it may, in milliseconds since 1970. */
  restartUntil: z.number().optional(),
  /** Saved before the machine is told to restart, so that nobody restarts another one meanwhile, and a worker that stops can go on. */
  restart: restartMarkSchema.optional(),
  /** What to change on the machine, or only to look at. */
  change: machineChangeSchema.optional(),
  /** What the owner has seen of it. The job stops when it would do something else. */
  preview: changePreviewSchema.optional(),
  /** The finding of a check that the change puts right. */
  finding: fixedFindingSchema.optional(),
  /** The records in DNS to change. */
  save: recordsSaveSchema.optional(),
  /** The service to look for before its name points at a machine, and what was found. */
  check: checkRequestSchema.optional(),
  checkResult: serviceCheckSchema.optional(),
  /** A monitor that is not saved yet, and what each place found. */
  monitorTry: monitorTrySchema.optional(),
  /** The machine whose latest errors to read. The job itself belongs to none, so that it waits for no other job of the machine. */
  logErrorsOf: idSchema.optional(),
  /** The row of the certificate to get or renew. */
  certificateId: idSchema.optional(),
  /** The row that says where to bring a certificate, and which. */
  certificateTargetId: idSchema.optional(),
  /** Where a TrueNAS system is, and what its setup does. */
  trueNas: trueNasJobSchema.optional(),
  /**
   * Why a benchmark runs, and until when it may begin, in milliseconds since 1970. `runId` is its row once it has begun. `isRepetition` is for the
   * one that shows whether a slow run was chance.
   */
  benchmark: z
    .object({
      trigger: benchmarkTriggerSchema,
      until: z.number().optional(),
      runId: idSchema.optional(),
      isRepetition: z.boolean().optional(),
    })
    .optional(),
  /** When a job that waits for something looks again, in milliseconds since 1970. */
  notBefore: z.number().optional(),
  /** By nameserver: how many looks one after the other it did not answer. */
  silentLooks: z.record(z.string(), z.number()).optional(),
  /** By nameserver: since when it has given the new addresses in every look, in milliseconds since 1970. */
  rightSince: z.record(z.string(), z.number()).optional(),
  /** How often the worker went on with it by itself after a stop in the middle. */
  timesContinued: z.number().optional(),
  /** By key: why a step that may fail did so. The job went on without it. */
  optionalStepProblems: z.record(z.string(), z.string()).optional(),
  /** Of the last failure. */
  failureReason: failureReasonSchema.optional(),
});
export type JobParameters = z.infer<typeof jobParametersSchema>;

/** Adds to what the job has now. */
export function saveJobParameters(transaction: Transaction, jobId: string, added: Partial<JobParameters>) {
  const row = transaction.select({ parameters: job.parameters }).from(job).where(eq(job.id, jobId)).get();
  const parameters = { ...jobParametersSchema.parse(row?.parameters), ...added };
  transaction.update(job).set({ parameters }).where(eq(job.id, jobId)).run();
}

/** Null takes away what an earlier run of the job left. */
export function saveOptionalStepProblem(
  transaction: Transaction,
  jobId: string,
  { stepKey, problem }: { stepKey: string; problem: string | null },
) {
  const row = transaction.select({ parameters: job.parameters }).from(job).where(eq(job.id, jobId)).get();
  const { [stepKey]: _earlier, ...others } = jobParametersSchema.parse(row?.parameters).optionalStepProblems ?? {};
  saveJobParameters(transaction, jobId, {
    optionalStepProblems: problem === null ? others : { ...others, [stepKey]: problem },
  });
}

/** Why the last setup went on without this step, until a later job of the type `ownType` does it. */
export function readOptionalStepProblem(
  database: Reader,
  machineId: string,
  { stepKey, ownType }: { stepKey: JobStepKey; ownType: JobType },
): { problem: string; finishedAt: Date | null } | null {
  const last = database
    .select()
    .from(job)
    .where(
      and(eq(job.machineId, machineId), eq(job.status, 'succeeded'), inArray(job.type, [...setupJobTypes, ownType])),
    )
    .orderBy(desc(job.finishedAt))
    .limit(1)
    .get();
  const problem = jobParametersSchema.safeParse(last?.parameters).data?.optionalStepProblems?.[stepKey];
  return problem === undefined ? null : { problem, finishedAt: last?.finishedAt ?? null };
}
