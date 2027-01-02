import { and, eq, inArray, isNotNull, notInArray, or } from 'drizzle-orm';
import {
  isDomainJob,
  isSetupJob,
  isTrueNasJob,
  jobStepKeys,
  jobTitles,
  refusedLoginMinutes,
  refusedLoginsBeforeWarning,
  type ChangeResult,
  type CheckRequest,
  type Connection,
  type HostKeyReading,
  type FirstLoginRemoval,
  type JobRepetition,
  type JobType,
  type NamesFix,
  type LockdownStart,
  type Login,
  type SetupJobType,
  type SetupStart,
  type UpdateRunStart,
  type UpdatesInstall,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { job, jobStep } from '../database/schema';
import { recordEvent } from '../events/events';
import { requestTask } from '../schedules/schedules';
import { findChangeProblem } from '../fixes/findChangeProblem';
import { findFixProblem } from '../fixes/findFixProblem';
import { keepsNames } from '../dns/machineNames';
import type { RecordsSave } from '../dns/recordsSave';
import { pointsOneName } from '../dns/pointedName';
import { findRoute } from '../home/homeGateway';
import type { PorkbunSettings } from '../integrations/porkbunAccess';
import type { PulseSettings } from '../integrations/pulseAccess';
import { findDeployProblem, findSendingProblem, findTestProblem } from '../logServers/findLogProblem';
import { findRegistrationProblem } from '../dokploy/registration';
import { findPulseProblem } from '../machines/pulseUsage';
import { readMainRoleCode } from '../machines/mainRole';
import { describeError, writeLog } from '../log';
import {
  eraseQueuedLogin,
  queueLogin,
  type JobRun,
  type QueuedSecret,
  type SecretSettings,
} from '../secrets/queuedLogins';
import {
  canLogInAlone,
  countRefusedLogins,
  findAccess,
  findActiveAddress,
  findSetupProblem,
  findSystemProblemOf,
  findWayIn,
  forgetOtherAccess,
  isTailscaleSsh,
  isUsable,
  readAccess,
  readShownHostKey,
  saveAccess,
  type Access,
  type AccessSettings,
} from '../ssh/access';
import { fingerprintOf } from '../ssh/fingerprint';
import {
  findFirstLoginProblem,
  findHomeNetworkProblem,
  findLockdownProblem,
  findTailnetAccess,
} from '../ssh/publicSsh';
import { findRestartProblem, findUpdatesProblem } from '../updatesOfMachines/findUpdatesProblem';
import {
  findActiveRun,
  findRunProblem,
  planRun,
  readUpdateRun,
  runIsGoing,
  startOver,
} from '../updatesOfMachines/updateRun';
import { jobParametersSchema, saveJobParameters, type JobParameters } from './jobParameters';
import { cancelledNote, type Job } from './claimJob';
import { hasJobAhead, isSaveUndone } from './runningJobs';
import { setupJobTypeOf } from './setupPlan';

export type JobStarted = ChangeResult<{ jobId: string }>;

/** Adds a job with all its steps to the queue. */
export function queueJob(
  transaction: Transaction,
  type: JobType,
  machineId: string | null,
  parameters: JobParameters,
): string {
  const { id } = transaction
    .insert(job)
    .values({ type, machineId, parameters: { ...parameters } })
    .returning({ id: job.id })
    .get();
  transaction
    .insert(jobStep)
    .values(jobStepKeys[type].map((key, order) => ({ jobId: id, key, order })))
    .run();
  return id;
}

const hasRunningStep = (database: Reader, condition: ReturnType<typeof eq>) =>
  Boolean(
    database
      .select({ id: jobStep.id })
      .from(jobStep)
      .innerJoin(job, eq(jobStep.jobId, job.id))
      .where(and(eq(jobStep.status, 'running'), condition))
      .get(),
  );

const tailscalePortProblem =
  'For root, port 22 of a Tailscale address is only for Tailscale SSH. Choose Tailscale SSH as the login method, or use another port';
const tailscaleSshProblem =
  'Fleet uses Tailscale SSH only as root on port 22 of the Tailscale IPv4 address, and never on a Proxmox node';
const jobsWithoutLogin: readonly JobType[] = ['read_host_key', 'update_names'];
export const busyProblem = 'Another job for this machine is waiting or running';
const noLoginProblem = 'Fleet has no working login on this machine';

function findRefusalProblem(database: Reader, machineId: string, tryAnyway: boolean): string | null {
  const refused = countRefusedLogins(database, machineId);
  if (tryAnyway || refused < refusedLoginsBeforeWarning) return null;
  return (
    `This machine refused ${refused} logins in the last ${refusedLoginMinutes} minutes. Another failed login could get Fleet's ` +
    'address banned, and many servers ban after 5. Choose "Try anyway" to continue'
  );
}

export function startHostKeyReading(
  database: Database,
  { machineId, connection }: HostKeyReading,
  { actor, settings }: { actor: string; settings: AccessSettings },
): JobStarted {
  return database.transaction(
    (transaction) => {
      const problem =
        findSetupProblem(transaction, machineId, settings) ??
        (hasJobAhead(transaction, machineId) ? busyProblem : null);
      if (problem) return { ok: false, problem };
      const known = findKnownWay(transaction, machineId, connection);
      if (!known) return { ok: false, problem: 'This address is no longer on the list' };
      const { way, access, route } = known;
      if (route.kind === 'blocked') return { ok: false, problem: route.problem };
      const { id: accessId } = saveAccess(transaction, way, {
        method: access?.method ?? 'fleet_key',
        status: access?.status ?? 'untested',
        hostKey: access?.hostKey ?? null,
      });
      recordJobEvent(transaction, 'read_host_key', { machineId, actor });
      return { ok: true, jobId: queueJob(transaction, 'read_host_key', machineId, { accessId }) };
    },
    { behavior: 'immediate' },
  );
}

function findKnownWay(database: Reader, machineId: string, { addressId, port, username }: Connection) {
  const host = findActiveAddress(database, machineId, addressId);
  if (!host) return undefined;
  const way = { machineId, host, port, username };
  return { way, access: findAccess(database, way), route: findRoute(database, way) };
}

type LoginJobType = SetupJobType | 'test_login';

export function startSetup(database: Database, start: SetupStart, options: StartOptions): JobStarted {
  return startWithLogin(database, setupJobTypeOf(readMainRoleCode(database, start.machineId)), start, options);
}

/** Tries the login that a setup would use, and checks the machine. Changes nothing on it. */
export const startLoginTest = (database: Database, start: SetupStart, options: StartOptions) =>
  startWithLogin(database, 'test_login', start, options);

interface StartOptions {
  actor: string;
  settings: AccessSettings;
}

/** Why this login does not fit the address, port and user. */
function findLoginProblem(database: Reader, access: Access, { method }: Login): string | null {
  const isTailscale = isTailscaleSsh(database, access);
  if ((method === 'tailscale_ssh') === isTailscale) return null;
  return isTailscale ? tailscalePortProblem : tailscaleSshProblem;
}

function startWithLogin(
  database: Database,
  type: LoginJobType,
  { machineId, connection, fingerprint, login, tryAnyway }: SetupStart,
  { actor, settings }: StartOptions,
): JobStarted {
  return withLogin(database, settings, login, (transaction) => {
    const problem =
      findSetupProblem(transaction, machineId, settings) ??
      (hasJobAhead(transaction, machineId) ? busyProblem : null) ??
      findRefusalProblem(transaction, machineId, tryAnyway);
    if (problem) return { ok: false, problem };
    const known = findKnownWay(transaction, machineId, connection);
    const hostKey = known?.access && readShownHostKey(transaction, known.access);
    if (!known?.access || !hostKey || fingerprintOf(hostKey) !== fingerprint) {
      return { ok: false, problem: 'The fingerprint is no longer the one you saw. Read it again' };
    }
    const loginProblem = findLoginProblem(transaction, known.access, login);
    if (loginProblem) return { ok: false, problem: loginProblem };
    // A test keeps what is known about a login that worked, so that a wrong password does not lose it.
    const isKept = type === 'test_login' && isUsable(known.access) && known.access.hostKey === hostKey;
    const access = isKept
      ? known.access
      : saveAccess(transaction, known.way, {
          method: login.method === 'password' ? 'password' : 'fleet_key',
          status: 'untested',
          hostKey,
        });
    if (isSetupJob(type)) forgetOtherAccess(transaction, access);
    recordJobEvent(transaction, type, { machineId, actor });
    return { ok: true, jobId: queueJob(transaction, type, machineId, { accessId: access.id, fingerprint }) };
  });
}

export function startLockdown(
  database: Database,
  { machineId, mayRestart, homeNetwork }: LockdownStart,
  { actor, settings }: { actor: string; settings: AccessSettings },
): JobStarted {
  return startWithFleetKey(database, 'lock_down_machine', {
    machineId,
    actor,
    parameters: { mayRestart, homeNetwork },
    findProblem: (transaction) =>
      findLockdownProblem(transaction, machineId, settings) ??
      findHomeNetworkProblem(transaction, machineId, homeNetwork),
    findAccess: (transaction) => findTailnetAccess(transaction, machineId, settings.FLEET_ADMIN_USER),
  });
}

export function turnOffFirstLogin(
  database: Database,
  { machineId, username }: FirstLoginRemoval,
  { actor, settings }: { actor: string; settings: AccessSettings },
): JobStarted {
  return startWithFleetKey(database, 'turn_off_first_login', {
    machineId,
    actor,
    parameters: { firstLogin: username },
    findProblem: (transaction) => findFirstLoginProblem(transaction, { machineId, username }, settings),
    findAccess: (transaction) => findWayIn(transaction, machineId, settings.FLEET_ADMIN_USER),
  });
}

/** For a machine that is set up already. The setup of a machine does the same in one of its steps. */
export function startPulseInstallation(
  database: Database,
  machineId: string,
  { actor, settings }: { actor: string; settings: AccessSettings & PulseSettings },
): JobStarted {
  return startWithFleetKey(database, 'install_pulse_agent', {
    machineId,
    actor,
    parameters: {},
    findProblem: (transaction) => findPulseProblem(transaction, machineId, settings),
    findAccess: (transaction) => findWayIn(transaction, machineId, settings.FLEET_ADMIN_USER),
  });
}

const logProblemFinders = {
  send_logs: findSendingProblem,
  deploy_log_server: findDeployProblem,
  test_log_servers: findTestProblem,
} as const satisfies Partial<Record<JobType, unknown>>;
type LogJobType = keyof typeof logProblemFinders;
const isLogJob = (type: JobType): type is LogJobType => type in logProblemFinders;

export const startLogJob = (
  database: Database,
  type: LogJobType,
  machineId: string,
  { actor, settings }: { actor: string; settings: AccessSettings & PulseSettings },
): JobStarted =>
  startWithFleetKey(database, type, {
    machineId,
    actor,
    parameters: {},
    findProblem: (transaction) => logProblemFinders[type](transaction, machineId, settings),
    findAccess: (transaction) => findWayIn(transaction, machineId, settings.FLEET_ADMIN_USER),
  });

/** For a machine that is set up already. The setup of a machine does the same in one of its steps. */
export function startRegistration(
  database: Database,
  machineId: string,
  { actor, settings }: { actor: string; settings: AccessSettings },
): JobStarted {
  return startWithFleetKey(database, 'register_in_dokploy', {
    machineId,
    actor,
    parameters: {},
    findProblem: (transaction) => findRegistrationProblem(transaction, machineId, settings),
    findAccess: (transaction) => findWayIn(transaction, machineId, settings.FLEET_ADMIN_USER),
  });
}

export interface JobOptions {
  actor: string;
  settings: AccessSettings;
}

export const startUpdates = (database: Database, { machineId, scope }: UpdatesInstall, options: JobOptions) =>
  startUpdatesJob(database, 'install_updates', { machineId, options, parameters: { updateScope: scope } });

/** Brings the schedule of the automatic updates to the machine. */
export const startUpdateSchedule = (database: Database, machineId: string, options: JobOptions) =>
  startUpdatesJob(database, 'apply_update_schedule', { machineId, options });

/** For the updates of several machines, in the step that saves which one is next. */
export const queueUpdates = (transaction: Transaction, { machineId, scope }: UpdatesInstall, options: JobOptions) =>
  queueWithFleetKey(
    transaction,
    'install_updates',
    describeUpdatesJob('install_updates', { machineId, options, parameters: { updateScope: scope } }),
  );

/**
 * For a restart that nobody asked for. It may wait beside other jobs of the machine until the window ends, and nothing is an event before
 * the machine really restarts.
 */
export function queueWindowRestart(
  transaction: Transaction,
  { machineId, until }: { machineId: string; until: Date },
  settings: AccessSettings,
): JobStarted {
  const access = findWayIn(transaction, machineId, settings.FLEET_ADMIN_USER);
  if (!access?.hostKey) return { ok: false, problem: noLoginProblem };
  const parameters = {
    restartUntil: until.getTime(),
    accessId: access.id,
    fingerprint: fingerprintOf(access.hostKey),
  };
  return { ok: true, jobId: queueJob(transaction, 'restart_machine', machineId, parameters) };
}

/** Updates the chosen machines one after the other, in the order of the page Updates. */
export function startUpdateRun(
  database: Database,
  start: UpdateRunStart,
  { actor, settings, order }: JobOptions & { order: readonly string[] },
): JobStarted {
  return database.transaction(
    (transaction) => {
      const updateRun = planRun(transaction, start, { order, actor });
      const problem =
        (findActiveRun(transaction) ? runIsGoing : null) ?? findRunProblem(transaction, updateRun.machines, settings);
      if (problem) return { ok: false, problem };
      recordJobEvent(transaction, 'update_machines', { machineId: null, actor });
      return { ok: true, jobId: queueJob(transaction, 'update_machines', null, { updateRun }) };
    },
    { behavior: 'immediate' },
  );
}

/** Goes on with the machines that are not done. */
function continueUpdateRun(transaction: Transaction, target: Job, { actor, settings }: JobOptions): JobStarted {
  const before = readUpdateRun(target);
  if (!before || target.status === 'succeeded') return { ok: false, problem: 'This job cannot be run again' };
  if (findActiveRun(transaction)) return { ok: false, problem: runIsGoing };
  const updateRun = { ...startOver(before), actor };
  const waiting = updateRun.machines.filter(({ state }) => state !== 'done');
  const problem = findRunProblem(transaction, waiting, settings);
  if (problem) return { ok: false, problem };
  recordJobEvent(transaction, 'update_machines', { machineId: null, actor });
  startAgain(transaction, target, { parameters: { updateRun }, isFirstLogin: false });
  return { ok: true, jobId: target.id };
}

export const startRestart = (database: Database, machineId: string, options: JobOptions) =>
  startUpdatesJob(database, 'restart_machine', { machineId, options });

const startUpdatesJob = (
  database: Database,
  type: UpdatesJobType,
  { machineId, options, parameters = {} }: { machineId: string; options: JobOptions; parameters?: JobParameters },
): JobStarted => startWithFleetKey(database, type, describeUpdatesJob(type, { machineId, options, parameters }));

const describeUpdatesJob = (
  type: UpdatesJobType,
  { machineId, options, parameters }: { machineId: string; options: JobOptions; parameters: JobParameters },
): FleetKeyJob => ({
  machineId,
  actor: options.actor,
  parameters,
  findProblem: (transaction) => findUpdatesJobProblem(transaction, type, machineId, options.settings),
  findAccess: (transaction) => findWayIn(transaction, machineId, options.settings.FLEET_ADMIN_USER),
});

const updatesJobTypes = ['install_updates', 'apply_update_schedule', 'restart_machine'] as const satisfies JobType[];
type UpdatesJobType = (typeof updatesJobTypes)[number];
const isUpdatesJob = (type: JobType): type is UpdatesJobType => (updatesJobTypes as readonly string[]).includes(type);

const findUpdatesJobProblem = (database: Reader, type: UpdatesJobType, machineId: string, settings: AccessSettings) =>
  findUpdatesProblem(database, machineId, settings) ??
  (type === 'restart_machine' ? findRestartProblem(database, machineId) : null);

const machineChangeTypes = ['preview_change', 'fix_check', 'change_firewall'] as const satisfies JobType[];
type MachineChangeType = (typeof machineChangeTypes)[number];
const isMachineChange = (type: JobType) => (machineChangeTypes as readonly string[]).includes(type);

/** Looks at a change of the firewall or of who gets in, or makes it. Always over the tailnet, which is the way in that has to stay. */
export const startMachineChange = (
  database: Database,
  type: MachineChangeType,
  {
    machineId,
    options: { actor, settings },
    parameters,
  }: { machineId: string; options: JobOptions; parameters: Pick<JobParameters, 'change' | 'preview' | 'finding'> },
): JobStarted =>
  startWithFleetKey(database, type, {
    machineId,
    actor,
    parameters,
    findProblem: (transaction) =>
      // Also for a preview that the owner confirms.
      (parameters.finding ? findFixProblem(transaction, { machineId, ...parameters.finding }) : null) ??
      findChangeProblem(transaction, machineId, settings),
    findAccess: (transaction) => findTailnetAccess(transaction, machineId, settings.FLEET_ADMIN_USER),
  });

/** **Fix it** on the names of a machine. The records are in DNS, so no job looks at the machine first. */
export function startNamesFix(
  database: Database,
  { machineId, mark }: NamesFix,
  { actor, settings }: { actor: string; settings: PorkbunSettings },
): JobStarted {
  const finding = { checkKey: 'dns_names', mark } as const;
  return database.transaction(
    (transaction) => {
      const problem = findFixProblem(transaction, { machineId, ...finding });
      if (problem) return { ok: false, problem };
      if (hasJobAhead(transaction, machineId)) return { ok: false, problem: busyProblem };
      const jobId = queueNamesUpdate(transaction, machineId, { actor, settings, finding });
      return jobId
        ? { ok: true, jobId }
        : { ok: false, problem: 'Fleet has not created any DNS names for this machine' };
    },
    { behavior: 'immediate' },
  );
}

/** After the identifier of a machine was changed. Waits for a job that runs on the machine, and does nothing without names. */
export function queueNamesUpdate(
  transaction: Transaction,
  machineId: string,
  { actor, settings, finding }: { actor: string; settings: PorkbunSettings; finding?: JobParameters['finding'] },
): string | null {
  if (!keepsNames(transaction, settings, machineId)) return null;
  recordJobEvent(transaction, 'update_names', { machineId, actor });
  return queueJob(transaction, 'update_names', machineId, { ...(finding && { finding }) });
}

/** Changes records in DNS. What they were and will be is in `save`, so the job can tell when somebody else changed one. */
export function queueRecordsSave(transaction: Transaction, save: RecordsSave): string {
  const type = pointsOneName(save) ? 'point_name' : 'change_records';
  recordJobEvent(transaction, type, { machineId: null, actor: save.actor });
  return queueJob(transaction, type, null, { save });
}

/** Asks the machine for the service, and changes nothing. */
export const queueServiceCheck = (transaction: Transaction, check: CheckRequest): string =>
  queueJob(transaction, 'check_service', null, { check });

/** Reads the domains and their records now. One that waits already will see the same. */
export function queueDomainReading(transaction: Transaction): string {
  const waiting = transaction
    .select({ id: job.id })
    .from(job)
    .where(and(eq(job.type, 'read_domains'), eq(job.status, 'queued')))
    .get();
  return waiting?.id ?? queueJob(transaction, 'read_domains', null, {});
}

interface FleetKeyJob {
  machineId: string;
  actor: string;
  parameters: Partial<JobParameters>;
  findProblem: (transaction: Transaction) => string | null;
  findAccess: (transaction: Transaction) => Access | undefined;
}

/** Queues a job for a machine that Fleet can log in to by itself, with the host key that the owner confirmed for it. */
const startWithFleetKey = (database: Database, type: JobType, wanted: FleetKeyJob): JobStarted =>
  database.transaction((transaction) => queueWithFleetKey(transaction, type, wanted), { behavior: 'immediate' });

function queueWithFleetKey(
  transaction: Transaction,
  type: JobType,
  { machineId, actor, parameters, findProblem, findAccess: findLogin }: FleetKeyJob,
): JobStarted {
  const problem = findProblem(transaction) ?? (hasJobAhead(transaction, machineId) ? busyProblem : null);
  if (problem) return { ok: false, problem };
  const access = findLogin(transaction);
  if (!access?.hostKey) return { ok: false, problem: noLoginProblem };
  // It changes nothing, and the change itself is an event.
  if (type !== 'preview_change') recordJobEvent(transaction, type, { machineId, actor });
  const fingerprint = fingerprintOf(access.hostKey);
  return {
    ok: true,
    jobId: queueJob(transaction, type, machineId, { ...parameters, accessId: access.id, fingerprint }),
  };
}

/** Saves the secrets for the job that `change` queues, before the worker can see that job. */
export function withLogin(
  database: Database,
  settings: SecretSettings,
  login: QueuedSecret | null,
  change: (transaction: Transaction) => JobStarted,
): JobStarted {
  let queuedFor: JobRun | undefined;
  try {
    return database.transaction(
      (transaction) => {
        const result = change(transaction);
        if (result.ok && login) {
          queuedFor = transaction
            .select({ id: job.id, queuedAt: job.queuedAt })
            .from(job)
            .where(eq(job.id, result.jobId))
            .get();
          if (queuedFor) queueLogin(settings, queuedFor, login);
        }
        return result;
      },
      { behavior: 'immediate' },
    );
  } catch (error) {
    if (queuedFor) eraseQueuedLogin(settings, queuedFor);
    throw error;
  }
}

/** Stops a job. A step that runs is stopped by the worker, which looks for this about every second. */
export function cancelJob(
  database: Database,
  jobId: string,
  { actor, settings }: { actor: string; settings: AccessSettings },
): ChangeResult {
  let cancelledRun: JobRun | undefined;
  const result = database.transaction(
    (transaction): ChangeResult => {
      const [target] = transaction
        .update(job)
        .set({ status: 'cancelled', finishedAt: new Date() })
        .where(and(eq(job.id, jobId), inArray(job.status, ['queued', 'running'])))
        .returning()
        .all();
      if (!target) return { ok: false, problem: 'This job has already finished' };
      cancelledRun = target;
      // A step that looks again later. One that runs now is ended by the worker.
      transaction
        .update(jobStep)
        .set({ status: 'failed', error: cancelledNote, finishedAt: new Date() })
        .where(and(eq(jobStep.jobId, jobId), eq(jobStep.status, 'pending'), isNotNull(jobStep.startedAt)))
        .run();
      cancelWaitingUpdates(transaction, target);
      if (!hasRunningStep(transaction, eq(job.id, jobId))) noteCutOffRestart(transaction, target);
      const message = `Cancelled: ${titleOf(target)}`;
      recordEvent(transaction, { machineId: target.machineId, type: 'job_cancelled', message, actor });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
  try {
    if (cancelledRun) eraseQueuedLogin(settings, cancelledRun);
  } catch (error) {
    // The job is cancelled nevertheless, and the worker goes on trying.
    writeLog('error', 'The login of a job could not be erased', { jobId, error: describeError(error) });
  }
  return result;
}

/** With a run over several machines, the installation that it has queued and that has not begun. */
export function cancelWaitingUpdates(transaction: Transaction, run: Job) {
  const updateRun = readUpdateRun(run);
  const waiting = updateRun?.machines.find(({ state }) => state === 'installing')?.jobId;
  if (!updateRun || !waiting) return;
  const { changes } = transaction
    .update(job)
    .set({ status: 'cancelled', finishedAt: new Date() })
    .where(and(eq(job.id, waiting), eq(job.status, 'queued')))
    .run();
  if (changes > 0) saveJobParameters(transaction, run.id, { updateRun: startOver(updateRun) });
}

export const notSeenBack =
  'Told to restart in its window, because its updates needed it. Fleet has not seen it come back yet';

/** A restart that was sent, and whose job was cancelled while no worker had it, such as after a stop of the worker. */
function noteCutOffRestart(transaction: Transaction, { machineId, parameters }: Job) {
  const mark = jobParametersSchema.safeParse(parameters).data?.restart;
  if (!mark || mark.isBack || !machineId) return;
  recordEvent(transaction, { machineId, type: 'machine_restarted', message: notSeenBack, actor: 'fleet' });
  requestTask(transaction, { taskKey: 'full_check', machineId, actor: 'fleet' });
}

/** Whether running a job again has to send a login, because no way in works without one. */
export const needsLogin = (database: Reader, target: Job, adminUser: string | undefined) =>
  (target.type === 'test_login' || startsWithLogin(database, target, adminUser)) &&
  !isAboutTailscaleSsh(database, target);

/** Whether a setup has to log in for the first time again, because no way in is known to work. */
const startsWithLogin = (database: Reader, { type, machineId }: Job, adminUser: string | undefined) =>
  isSetupJob(type) && machineId !== null && !canLogInAlone(database, machineId, adminUser);

function isAboutTailscaleSsh(database: Reader, { parameters }: Job): boolean {
  const accessId = jobParametersSchema.safeParse(parameters).data?.accessId;
  const access = accessId && readAccess(database, accessId);
  return Boolean(access && isTailscaleSsh(database, access));
}

/**
 * Continues with the first step that has not succeeded. A job that had succeeded stays as it is, and a new one with
 * the same settings does everything again.
 */
export function runJobAgain(
  database: Database,
  { jobId, login, tryAnyway }: JobRepetition,
  { actor, settings }: { actor: string; settings: AccessSettings & PulseSettings },
): JobStarted {
  return withLogin(database, settings, login, (transaction) => {
    const target = transaction.select().from(job).where(eq(job.id, jobId)).get();
    const parameters = jobParametersSchema.safeParse(target?.parameters);
    if (target && parameters.success && isDomainJob(target.type)) {
      return runDomainJobAgain(transaction, target, { actor, parameters: parameters.data });
    }
    if (target?.type === 'update_machines') return continueUpdateRun(transaction, target, { actor, settings });
    if (!target?.machineId || !parameters.success) return { ok: false, problem: 'This job cannot be run again' };
    const { machineId } = target;
    // What the owner asks for does not wait for a window.
    const {
      restartUntil: _until,
      restart: _restart,
      notBefore: _notBefore,
      timesContinued: _times,
      ...repeated
    } = parameters.data;
    if (hasJobAhead(transaction, machineId)) return { ok: false, problem: busyProblem };
    const { FLEET_ADMIN_USER: adminUser } = settings;
    if (!login && needsLogin(transaction, target, adminUser)) {
      return { ok: false, problem: 'Fleet cannot log in automatically yet. Enter the login again' };
    }
    const type = target.type as JobType;
    const problem =
      findRepetitionProblem(transaction, target, { machineId, parameters: parameters.data, settings }) ??
      (jobsWithoutLogin.includes(type) ? null : findRefusalProblem(transaction, machineId, tryAnyway));
    if (problem) return { ok: false, problem };
    const access = login && parameters.data.accessId && readAccess(transaction, parameters.data.accessId);
    const loginProblem = access ? findLoginProblem(transaction, access, login) : null;
    if (loginProblem) return { ok: false, problem: loginProblem };
    recordJobEvent(transaction, type, { machineId, actor });
    if (target.status === 'succeeded') {
      // The new job has not logged in yet.
      const { hasLoggedIn: _, ...settingsOfJob } = repeated;
      return { ok: true, jobId: queueJob(transaction, type, machineId, settingsOfJob) };
    }
    const isFirstLogin = Boolean(login) || startsWithLogin(transaction, target, adminUser);
    startAgain(transaction, target, { parameters: repeated, isFirstLogin });
    return { ok: true, jobId };
  });
}

/** Puts a job that has ended back in the queue, with the steps that have not succeeded. */
function startAgain(
  transaction: Transaction,
  { id: jobId }: Job,
  { parameters, isFirstLogin }: { parameters: JobParameters; isFirstLogin: boolean },
) {
  // Skipped ones too, because what was missing may be there now.
  transaction
    .update(jobStep)
    .set({ status: 'pending', error: null, startedAt: null, finishedAt: null })
    .where(
      and(
        eq(jobStep.jobId, jobId),
        // The first step is the one that uses a login.
        or(notInArray(jobStep.status, ['succeeded']), isFirstLogin ? eq(jobStep.order, 0) : undefined),
      ),
    )
    .run();
  const { failureReason: _, ...kept } = parameters;
  transaction
    .update(job)
    .set({ status: 'queued', queuedAt: new Date(), finishedAt: null, parameters: kept })
    .where(eq(job.id, jobId))
    .run();
}

/** Safe at any time, because each change is compared with what is in DNS right before it is made. */
function runDomainJobAgain(
  transaction: Transaction,
  target: Job,
  { actor, parameters }: { actor: string; parameters: JobParameters },
): JobStarted {
  if (['queued', 'running'].includes(target.status) || hasRunningStep(transaction, eq(job.id, target.id))) {
    return { ok: false, problem: 'This job is waiting or running' };
  }
  if (parameters.save && isSaveUndone(transaction, parameters.save.saveId)) {
    return { ok: false, problem: 'You undid these changes. Make them again on the Domains page' };
  }
  const type = target.type as JobType;
  const { notBefore: _, timesContinued: _times, silentLooks: _looks, rightSince: _since, ...kept } = parameters;
  recordJobEvent(transaction, type, { machineId: null, actor });
  if (target.status === 'succeeded') return { ok: true, jobId: queueJob(transaction, type, null, kept) };
  startAgain(transaction, target, { parameters: kept, isFirstLogin: false });
  return { ok: true, jobId: target.id };
}

/** What has changed since the job was started can make it unsafe. */
function findRepetitionProblem(
  database: Reader,
  target: Job,
  {
    machineId,
    parameters,
    settings,
  }: { machineId: string; parameters: JobParameters; settings: AccessSettings & PulseSettings },
): string | null {
  const type = target.type as JobType;
  const { finding } = parameters;
  const isUnfinished = type !== 'preview_change' && target.status !== 'succeeded';
  const fixProblem = finding ? findFixProblem(database, { machineId, ...finding }, { isUnfinished }) : null;
  if (fixProblem) return fixProblem;
  if (isTrueNasJob(type)) return "Start again on the machine's TrueNAS tab, with a new check and the temporary key";
  if (type === 'read_host_key') return findSetupProblem(database, machineId, settings);
  if (type === 'update_names') return null;
  if (type === 'lock_down_machine') {
    return (
      findLockdownProblem(database, machineId, settings) ??
      findHomeNetworkProblem(database, machineId, parameters.homeNetwork ?? null)
    );
  }
  if (type === 'install_pulse_agent') return findPulseProblem(database, machineId, settings);
  if (isLogJob(type)) return logProblemFinders[type](database, machineId, settings);
  if (type === 'register_in_dokploy') return findRegistrationProblem(database, machineId, settings);
  if (type === 'run_benchmark') return `Start a new one with "Benchmark now" on the machine's Benchmarks tab`;
  if (type === 'turn_off_first_login') {
    return findFirstLoginProblem(database, { machineId, username: parameters.firstLogin ?? '' }, settings);
  }
  if (isUpdatesJob(type)) return findUpdatesJobProblem(database, type, machineId, settings);
  if (isMachineChange(type)) return findChangeProblem(database, machineId, settings);
  const systemProblem = findSystemProblemOf(database, machineId);
  if (systemProblem) return systemProblem;
  return isSetupJob(type) && type !== setupJobTypeOf(readMainRoleCode(database, machineId))
    ? 'The main role of this machine has changed since then, so this setup no longer applies. Start a new one with "Set up"'
    : null;
}

export function recordJobEvent(
  transaction: Transaction,
  type: JobType,
  { machineId, actor }: { machineId: string | null; actor: string },
) {
  recordEvent(transaction, { machineId, type: 'job_started', message: `Started: ${jobTitles[type]}`, actor });
}

const titleOf = ({ type }: Job) => (type in jobTitles ? jobTitles[type as JobType] : type);
