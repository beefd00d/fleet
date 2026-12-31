import { and, eq } from 'drizzle-orm';
import {
  type ChangeResult,
  type CheckDifference,
  type FirewallChangeRequest,
  type FixFinding,
  type FixStart,
  type MachineChange,
  type ShownPreview,
} from '../../shared';
import { markOfDifference } from '../checks/accept';
import { showText } from '../checks/observation';
import type { Database, Reader } from '../database/connection';
import { checkResult, firewallState, fleetKey, job, jobStep, machine } from '../database/schema';
import { readSavedAudit } from '../detection/savedAudit';
import { findRuleProblem } from '../firewall/findRuleProblem';
import { groupRules, readUfwRules } from '../firewall/rules';
import { startMachineChange, type JobOptions } from '../jobs/changeJobs';
import { jobParametersSchema } from '../jobs/jobParameters';
import type { AccessSettings } from '../ssh/access';
import { fingerprintOf } from '../ssh/fingerprint';
import { describeCentralFix } from './centralCommands';
import { findChangeProblem } from './findChangeProblem';
import { needsLockdown, resolveFinding, type Resolution } from './resolveFinding';

const incomplete = 'This preview is not complete. Start again';
const findingGone = 'This finding is not open any more. Look at what is there now';

function findOpenDifference(database: Reader, { machineId, checkKey, mark }: FixFinding): CheckDifference | undefined {
  const row = database
    .select({ differences: checkResult.differences })
    .from(checkResult)
    .where(and(eq(checkResult.machineId, machineId), eq(checkResult.checkKey, checkKey)))
    .get();
  return row?.differences?.find((difference) => markOfDifference(difference) === mark);
}

function closeSshFirst(database: Reader, machineId: string): Resolution {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const reason = 'Public SSH is not closed on this machine yet. Closing it puts this right too';
  return target?.isCentral
    ? {
        reason: `${reason}. Fleet runs on this machine, so do it on the workstation that installed it, in the same folder`,
        commands: [`./bootstrap/install.sh --lockdown ${target.name ?? '<name>'}`],
      }
    : { reason: `${reason}. Press "Close public SSH" on the page of the machine` };
}

function resolve(database: Reader, finding: FixFinding, settings: AccessSettings): Resolution | null {
  const difference = findOpenDifference(database, finding);
  if (!difference) return null;
  const audit = readSavedAudit(database, finding.machineId)?.audit;
  if (!audit) return { reason: 'Fleet has no answer of this machine that it could work from. Press "Check now"' };
  const fingerprints = database.select({ fingerprint: fleetKey.fingerprint }).from(fleetKey).all();
  const resolution = resolveFinding({
    key: finding.checkKey,
    difference,
    audit,
    adminUser: settings.FLEET_ADMIN_USER,
    fleetFingerprints: new Set(fingerprints.map(({ fingerprint }) => fingerprint)),
    adminFingerprints: new Set(settings.FLEET_ADMIN_SSH_KEYS.map(fingerprintOf)),
  });
  const isLockdownMissing =
    'change' in resolution && resolution.change.type === 'role' && needsLockdown(finding.checkKey, difference, audit);
  return isLockdownMissing ? closeSshFirst(database, finding.machineId) : resolution;
}

/** **Fix it**: finds out what puts the finding right, and lets the worker look at what that would change. Changes nothing. */
export function startFix(
  database: Database,
  finding: FixFinding,
  options: JobOptions,
): ChangeResult<{ start: FixStart }> {
  const { machineId, checkKey, mark } = finding;
  const { settings } = options;
  const byHand = (reason: string, commands: string[] = []) =>
    ({ ok: true, start: { kind: 'by_hand', reason, commands } }) as const;
  const resolution = resolve(database, finding, settings);
  if (!resolution) return { ok: false, problem: findingGone };
  if (!('change' in resolution)) return byHand(resolution.reason, resolution.commands);
  const { change } = resolution;
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const ruleProblem = target && change.type === 'firewall_rules' ? findProblem(database, target, change) : null;
  if (ruleProblem) return byHand(ruleProblem);
  if (target?.isCentral) {
    const { reason, commands } = describeCentralFix(change, settings.FLEET_ADMIN_USER);
    return byHand(reason, commands);
  }
  const problem = findChangeProblem(database, machineId, settings);
  if (problem) return byHand(problem);
  const result = startMachineChange(database, 'preview_change', {
    machineId,
    options,
    parameters: { change, finding: { checkKey, mark } },
  });
  return result.ok ? { ok: true, start: { kind: 'preview', jobId: result.jobId } } : result;
}

type RuleChange = Extract<MachineChange, { type: 'firewall_rules' }>;

const readRules = (database: Reader, machineId: string) =>
  readUfwRules(database.select().from(firewallState).where(eq(firewallState.machineId, machineId)).get()?.rules ?? []);

const findProblem = (database: Reader, target: typeof machine.$inferSelect, change: RuleChange) =>
  findRuleProblem(database, target, {
    change,
    rules: readRules(database, target.id),
    audit: readSavedAudit(database, target.id)?.audit ?? null,
  });

/** Looks at what adding, editing or removing a rule would change. */
export function startFirewallChange(
  database: Database,
  { machineId, add, remove }: FirewallChangeRequest,
  options: JobOptions,
): ChangeResult<{ start: FixStart }> {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const removed =
    remove === null ? [] : groupRules(readRules(database, machineId)).find(({ mark }) => mark === remove)?.rules;
  if (!target || !removed) return { ok: false, problem: 'This rule is not there any more. Load the page again' };
  if (!add && removed.length === 0) return { ok: false, problem: 'There is nothing to change' };
  const change: RuleChange = { type: 'firewall_rules', add: add ? [add] : [], remove: removed };
  const problem = findProblem(database, target, change);
  if (problem) return { ok: false, problem };
  if (target.isCentral) {
    return { ok: true, start: { kind: 'by_hand', ...describeCentralFix(change, options.settings.FLEET_ADMIN_USER) } };
  }
  const result = startMachineChange(database, 'preview_change', {
    machineId,
    options,
    parameters: { change },
  });
  return result.ok ? { ok: true, start: { kind: 'preview', jobId: result.jobId } } : result;
}

const readPreviewJob = (database: Reader, jobId: string) => {
  const row = database
    .select()
    .from(job)
    .where(and(eq(job.id, jobId), eq(job.type, 'preview_change')))
    .get();
  const parameters = row && jobParametersSchema.safeParse(row.parameters).data;
  return row && parameters ? { row, parameters } : null;
};

/** The lines of a change stay apart. Everything else that could mislead is replaced. */
const showLines = (text: string) => text.split('\n').map(showText).join('\n');

export function readPreview(database: Reader, jobId: string): ShownPreview {
  const found = readPreviewJob(database, jobId);
  if (!found) return { state: 'failed', problem: 'This preview is gone. Start again' };
  const { row, parameters } = found;
  if (row.status === 'queued' || row.status === 'running') return { state: 'looking' };
  if (row.status === 'succeeded' && parameters.preview) {
    const { changes, notes } = parameters.preview;
    return { state: 'ready', changes: changes.map(showLines), notes: notes.map(showLines) };
  }
  const step = database.select({ error: jobStep.error }).from(jobStep).where(eq(jobStep.jobId, jobId)).get();
  return { state: 'failed', problem: showText(step?.error ?? 'Fleet could not look at the machine') };
}

/** Starts the change that the owner has just seen. The worker looks again, and stops when it would be another one. */
export function applyPreview(database: Database, jobId: string, options: JobOptions): ChangeResult<{ jobId: string }> {
  const found = readPreviewJob(database, jobId);
  const machineId = found?.row.machineId;
  if (!machineId || found.row.status !== 'succeeded') return { ok: false, problem: incomplete };
  const { change, preview, finding } = found.parameters;
  if (!change || !preview) return { ok: false, problem: incomplete };
  if (preview.changes.length === 0) return { ok: false, problem: 'There is nothing that Fleet could change' };
  if (finding && !findOpenDifference(database, { machineId, ...finding })) return { ok: false, problem: findingGone };
  return startMachineChange(database, finding ? 'fix_check' : 'change_firewall', {
    machineId,
    options,
    parameters: { change, preview, ...(finding && { finding }) },
  });
}
