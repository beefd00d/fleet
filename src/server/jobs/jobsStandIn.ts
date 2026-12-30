import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  jobStepKeys,
  jobStepTitles,
  jobTitles,
  refusedLoginMinutes,
  refusedLoginsBeforeWarning,
  type ChangeResult,
  type HostKeyReading,
  type JobPage,
  type JobStepView,
  type JobSummary,
  type JobType,
  type JoinKey,
  type MachineAccess,
  type SetupStart,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { machine, machineAddress } from '../database/schema';
import { formatMoment } from '../formatMoment';
import type { ConnectedServices } from './setupPlan';

// Plays the job engine for the wizard, in memory. It never connects to a machine and keeps no login. In production it
// refuses everything, so that nobody takes its made-up answers for real ones.

/** Connections that end in a certain way, for the tests of the screens. Every other one works. */
export const playedPorts = { noAnswer: 9, otherFingerprintAfterFirst: 2200 } as const;
export const playedRefusedUsername = 'refused';

const readingMilliseconds = 1200;
const joinKeyMinutes = 60;
const kindsWithSetup: readonly string[] = ['vps', 'dedicated'];
const lifecyclesWithSetup: readonly string[] = ['draft', 'failed'];
const notReady = 'This version of Fleet cannot set up machines yet';

interface PlayedJob {
  id: string;
  type: JobType;
  machineId: string;
  machineName: string | null;
  startedAt: number;
  isCancelled: boolean;
  failure: string | null;
}

interface PlayedState {
  jobs: PlayedJob[];
  ways: Map<string, MachineAccess['ways']>;
  refusals: { machineId: string; at: number }[];
}

export function createJobsStandIn({ isProduction, now = Date.now }: { isProduction: boolean; now?: () => number }) {
  const state: PlayedState = { jobs: [], ways: new Map(), refusals: [] };

  const countRefusals = (machineId: string) =>
    state.refusals.filter(
      (refusal) => refusal.machineId === machineId && now() - refusal.at < refusedLoginMinutes * 60 * 1000,
    ).length;

  const isReading = (job: PlayedJob) =>
    job.type === 'read_host_key' && !job.isCancelled && now() - job.startedAt < readingMilliseconds;

  const stateOf = (job: PlayedJob): JobSummary['state'] => {
    if (job.isCancelled) return 'cancelled';
    if (isReading(job)) return 'running';
    if (job.failure) return 'failed';
    return job.type === 'read_host_key' ? 'succeeded' : 'queued';
  };

  const isUnfinished = (job: PlayedJob) => ['queued', 'running'].includes(stateOf(job));

  const summarize = (job: PlayedJob): JobSummary => ({
    id: job.id,
    type: job.type,
    title: jobTitles[job.type],
    state: stateOf(job),
    createdAt: formatMoment(new Date(job.startedAt)),
    finishedAt: isUnfinished(job) ? null : formatMoment(new Date(job.startedAt)),
  });

  const findProblem = (database: Reader, machineId: string): string | null => {
    const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
    if (!target) return 'This machine no longer exists';
    if (isProduction) return notReady;
    if (target.isCentral) return 'Fleet does not set up the machine that it runs on';
    if (target.lifecycle === 'awaiting_ip') return 'Fleet needs the IP address of this machine first';
    if (!lifecyclesWithSetup.includes(target.lifecycle)) return 'This machine does not wait for a setup';
    return kindsWithSetup.includes(target.kind) ? null : 'Fleet cannot set up this kind of machine yet';
  };

  const start = (
    database: Reader,
    type: JobType,
    machineId: string,
    failure: string | null,
  ): ChangeResult<{ jobId: string }> => {
    const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
    if (state.jobs.some((job) => job.machineId === machineId && isUnfinished(job))) {
      return { ok: false, problem: 'Another job of this machine has not finished' };
    }
    const job: PlayedJob = {
      id: randomUUID(),
      type,
      machineId,
      machineName: target?.name ?? null,
      startedAt: now(),
      isCancelled: false,
      failure,
    };
    state.jobs.push(job);
    return { ok: true, jobId: job.id };
  };

  const findHost = (database: Reader, { machineId, connection }: HostKeyReading) => {
    const address = database.select().from(machineAddress).where(eq(machineAddress.id, connection.addressId)).get();
    return address?.machineId === machineId ? address.address : null;
  };

  return {
    readMachineAccess(database: Database, machineId: string): MachineAccess | null {
      if (!database.select({ id: machine.id }).from(machine).where(eq(machine.id, machineId)).get()) return null;
      return {
        problem: findProblem(database, machineId),
        refusedLogins: countRefusals(machineId),
        publicKeys: isProduction
          ? null
          : { ed25519: 'ssh-ed25519 AAAAexample-only fleet', rsa4096: 'ssh-rsa AAAAexample-only fleet' },
        ways: state.ways.get(machineId) ?? [],
      };
    },

    startHostKeyReading(database: Database, input: HostKeyReading): ChangeResult<{ jobId: string }> {
      const problem = findProblem(database, input.machineId);
      if (problem) return { ok: false, problem };
      const host = findHost(database, input);
      if (!host) return { ok: false, problem: 'This address is no longer on the list' };
      const { port, username } = input.connection;
      const hasAnswer = port !== playedPorts.noAnswer;
      const result = start(
        database,
        'read_host_key',
        input.machineId,
        hasAnswer ? null : `${host} did not answer on port ${port} for 10 minutes`,
      );
      if (result.ok && hasAnswer) {
        const before = state.ways.get(input.machineId)?.find((way) => way.host === host && way.port === port);
        const seed = `${host} ${port} ${Boolean(before) && port === playedPorts.otherFingerprintAfterFirst}`;
        const fingerprint = `SHA256:${createHash('sha256').update(seed).digest('base64').replace('=', '')}`;
        // Stays until a setup starts with it, which is how the owner accepts it.
        const hasChanged =
          before !== undefined && (before.fingerprint !== fingerprint || before.status === 'host_key_changed');
        const others = (state.ways.get(input.machineId) ?? []).filter((way) => way.host !== host || way.port !== port);
        state.ways.set(input.machineId, [
          {
            host,
            port,
            username,
            method: 'fleet_key',
            fingerprint,
            status: hasChanged ? 'host_key_changed' : 'untested',
          },
          ...others,
        ]);
      }
      return result;
    },

    startSetup(database: Database, input: SetupStart): ChangeResult<{ jobId: string }> {
      const problem = findProblem(database, input.machineId);
      if (problem) return { ok: false, problem };
      const host = findHost(database, input);
      const way = state.ways
        .get(input.machineId)
        ?.find((known) => known.host === host && known.port === input.connection.port);
      if (way?.fingerprint !== input.fingerprint) {
        return { ok: false, problem: 'The machine has another fingerprint now. Read it again' };
      }
      const refusals = countRefusals(input.machineId);
      if (refusals >= refusedLoginsBeforeWarning && !input.tryAnyway) {
        return { ok: false, problem: `The machine refused ${refusals} logins. Confirm that Fleet should try again` };
      }
      const isRefused = input.connection.username === playedRefusedUsername;
      const result = start(
        database,
        'set_up_machine',
        input.machineId,
        isRefused ? 'The machine refused the login' : null,
      );
      if (result.ok) {
        way.username = input.connection.username;
        way.method = input.login.method;
        way.status = isRefused ? 'refused' : 'working';
        if (isRefused) state.refusals.push({ machineId: input.machineId, at: now() });
      }
      return result;
    },

    readJob(jobId: string): JobPage | null {
      const job = state.jobs.find(({ id }) => id === jobId);
      if (!job) return null;
      const summary = summarize(job);
      const firstStep: Partial<Record<JobSummary['state'], JobStepView['state']>> = {
        running: 'running',
        succeeded: 'succeeded',
        failed: 'failed',
      };
      return {
        ...summary,
        machineId: job.machineId,
        machineName: job.machineName,
        steps: jobStepKeys[job.type].map((key, index) => ({
          key,
          title: jobStepTitles[key],
          state: index === 0 ? (firstStep[summary.state] ?? 'pending') : 'pending',
          note: index === 0 && summary.state === 'failed' ? job.failure : null,
          startedAt: null,
          finishedAt: null,
        })),
        isActive: isUnfinished(job),
        canCancel: isUnfinished(job),
        canRunAgain: false,
        needsLogin: true,
        refusedLogins: countRefusals(job.machineId),
      };
    },

    listMachineJobs: (machineId: string): JobSummary[] =>
      state.jobs
        .filter((job) => job.machineId === machineId)
        .map(summarize)
        .toReversed(),

    cancelJob(jobId: string): ChangeResult {
      const job = state.jobs.find(({ id }) => id === jobId);
      if (!job || !isUnfinished(job)) return { ok: false, problem: 'This job has finished already' };
      job.isCancelled = true;
      return { ok: true };
    },

    /** The word `example` makes sure that Tailscale refuses this key. */
    createJoinKey(database: Database, machineId: string): ChangeResult<JoinKey> {
      const problem = findProblem(database, machineId);
      if (problem) return { ok: false, problem };
      return {
        ok: true,
        authKey: `tskey-auth-example-${randomBytes(8).toString('hex')}`,
        validMinutes: joinKeyMinutes,
      };
    },

    /** No screen connects one of these to Fleet yet. */
    readConnectedServices: (): ConnectedServices => ({ dns: false, pulse: false, logs: false, dokploy: false }),
  };
}
