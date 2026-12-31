import { and, eq } from 'drizzle-orm';
import {
  type ChangeResult,
  type CheckDifference,
  type FirewallChangeRequest,
  type FixFinding,
  type FixStart,
  type MachineChange,
  type ShownPreview,
  type UfwRule,
} from '../../shared';
import { markOfDifference } from '../checks/accept';
import { showText } from '../checks/observation';
import type { Database, Reader } from '../database/connection';
import { checkResult, expectedState, firewallState, fleetKey, job, jobStep, machine } from '../database/schema';
import { readSavedAudit } from '../detection/savedAudit';
import { readExpected } from '../checks/compare';
import { itemOfRule } from '../checks/judges/firewall';
import { findSwapped, isOrder } from '../checks/orderOfRules';
import { formatMoment } from '../formatMoment';
import { findOrderProblem, findReloadProblem, findRuleProblem } from '../firewall/findRuleProblem';
import { groupRules, readUfwRules } from '../firewall/rules';
import { startMachineChange, type JobOptions } from '../jobs/changeJobs';
import { jobParametersSchema } from '../jobs/jobParameters';
import type { AccessSettings } from '../ssh/access';
import { fingerprintOf } from '../ssh/fingerprint';
import { deleteRuleCommand, describeCentralFix, listRulesCommand } from './centralCommands';
import { findChangeProblem } from './findChangeProblem';
import { needsLockdown, reloadCommand, resolveFinding, type Resolution } from './resolveFinding';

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

const sameOptions = 'If you installed it with --ssh-identity or --ssh-option, give the same again';

function closeSshFirst(database: Reader, machineId: string): Resolution {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const reason = 'Public SSH is not closed on this machine yet. Closing it puts this right too';
  return target?.isCentral
    ? {
        reason: `${reason}. Fleet runs on this machine, so do it on the workstation that installed it, in the same folder. ${sameOptions}`,
        commands: [`./bootstrap/install.sh --lockdown ${target.name ?? '<name>'}`],
      }
    : { reason: `${reason}. Press "Close public SSH" on the page of the machine` };
}

function resolve(database: Reader, finding: FixFinding, settings: AccessSettings): Resolution | null {
  const difference = findOpenDifference(database, finding);
  if (!difference) return null;
  const target = database.select().from(machine).where(eq(machine.id, finding.machineId)).get();
  if (target && finding.checkKey === 'firewall_rules' && isOrder(difference)) return describeOrderFix(database, target);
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

const orderIsRight = 'The rules have the expected order by now. Press "Check now"';

/** `ufw` cannot move a rule, so the owner takes one out and puts it back at another place. Every rule that stands wrong is one round. */
function describeOrderFix(database: Reader, target: typeof machine.$inferSelect): Resolution {
  const saved = readSavedAudit(database, target.id);
  const rules = readRules(database, target.id);
  const row = database
    .select()
    .from(expectedState)
    .where(and(eq(expectedState.machineId, target.id), eq(expectedState.checkKey, 'firewall_rules')))
    .get();
  const items = rules.map((rule) => ({ ...itemOfRule(rule), rule }));
  const [pair] = findSwapped(items, readExpected(row) ?? []);
  if (!pair) return { reason: orderIsRight };
  const [first, second] = pair;
  const between = items.filter((item) => item !== second);
  const after = between.flatMap((item) => (item === first ? [second, first] : [item]));
  const [present, rulesBetween, rulesAfter] = [items, between, after].map((list) => list.map(({ rule }) => rule)) as [
    UfwRule[],
    UfwRule[],
    UfwRule[],
  ];
  const reason = `"${second.value}" has to come before "${first.value}", because the first rule that fits counts`;
  const problem = findOrderProblem(database, target, {
    rules: present,
    between: rulesBetween,
    after: rulesAfter,
    audit: saved?.audit ?? null,
  });
  if (problem) return { reason: `${reason}. But do not move it: ${problem}` };
  return {
    reason:
      `${reason}. Fleet moves no rule, so do it on the machine: delete the first of these two, and insert it again at the number of the ` +
      `other one, written as "sudo ufw show added" shows it. If more rules are in the wrong place, the next check says so.${describeAge(saved)}`,
    commands: ['sudo ufw show added', listRulesCommand, deleteRuleCommand, 'sudo ufw insert <number> <rule>'],
  };
}

/** Commands go by what the machine said last, and nothing on it judges them again. */
const describeAge = (saved: ReturnType<typeof readSavedAudit>) =>
  saved
    ? ` This goes by what the machine said at ${formatMoment(saved.seenAt)}. If a rule was changed since then, press "Check now" first`
    : '';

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
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const resolution = resolve(database, finding, settings);
  if (!resolution) return { ok: false, problem: findingGone };
  if (!('change' in resolution)) {
    const reloadProblem =
      target && resolution.commands?.includes(reloadCommand) ? findProblemOfReload(database, target) : null;
    return reloadProblem ? byHand(reloadProblem) : byHand(resolution.reason, resolution.commands);
  }
  const { change } = resolution;
  const ruleProblem = target && change.type === 'firewall_rules' ? findProblem(database, target, change) : null;
  if (ruleProblem) return byHand(ruleProblem);
  if (target?.isCentral) {
    const { reason, commands } = describeForCentral(database, target.id, change, settings);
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

const findProblemOfReload = (database: Reader, target: typeof machine.$inferSelect) =>
  findReloadProblem(database, target, {
    rules: readRules(database, target.id),
    audit: readSavedAudit(database, target.id)?.audit ?? null,
  });

function describeForCentral(database: Reader, machineId: string, change: MachineChange, settings: AccessSettings) {
  const { reason, commands } = describeCentralFix(change, settings.FLEET_ADMIN_USER);
  const age = change.type === 'firewall_rules' ? describeAge(readSavedAudit(database, machineId)) : '';
  return { reason: age ? `${reason}.${age}` : reason, commands };
}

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
    return {
      ok: true,
      start: { kind: 'by_hand', ...describeForCentral(database, target.id, change, options.settings) },
    };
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
