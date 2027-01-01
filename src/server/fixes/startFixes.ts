import { and, eq } from 'drizzle-orm';
import {
  readAuditCheck,
  type ChangeResult,
  type CheckDifference,
  type CheckKey,
  type FirewallChangeRequest,
  type FixFinding,
  type FixStart,
  type MachineChange,
  type ShownPreview,
  type UfwRule,
} from '../../shared';
import { markOfDifference } from '../checks/accept';
import { readExpected } from '../checks/compare';
import { itemOfFile, itemOfRule } from '../checks/judges/firewall';
import { showText } from '../checks/observation';
import { findSwapped, isOrder } from '../checks/orderOfRules';
import type { Database, Reader } from '../database/connection';
import { checkResult, expectedState, firewallState, fleetKey, job, jobStep, machine } from '../database/schema';
import { readSavedAudit } from '../detection/savedAudit';
import { formatMoment } from '../formatMoment';
import {
  adviceFor,
  findOrderProblem,
  findReloadProblem,
  findRuleProblem,
  findUnknownFact,
  reloadCommand,
  type KnownRules,
} from '../firewall/findRuleProblem';
import { describeInWords, groupRules, readUfwRules } from '../firewall/rules';
import { startMachineChange, type JobOptions } from '../jobs/changeJobs';
import { jobParametersSchema } from '../jobs/jobParameters';
import type { AccessSettings } from '../ssh/access';
import { fingerprintOf } from '../ssh/fingerprint';
import { deleteRuleCommand, describeCentralFix, listRulesCommand, writeInsertCommand } from './centralCommands';
import { findChangeProblem } from './findChangeProblem';
import { needsLockdown, resolveFinding, type Resolution } from './resolveFinding';

const incomplete = 'This preview is not complete. Start again';
const findingGone = 'This finding is not open any more. Look at what is there now';

const readOpenDifferences = (database: Reader, machineId: string, checkKey: CheckKey) =>
  database
    .select({ differences: checkResult.differences })
    .from(checkResult)
    .where(and(eq(checkResult.machineId, machineId), eq(checkResult.checkKey, checkKey)))
    .get()?.differences ?? [];

const findOpenDifference = (database: Reader, { machineId, checkKey, mark }: FixFinding): CheckDifference | undefined =>
  readOpenDifferences(database, machineId, checkKey).find((difference) => markOfDifference(difference) === mark);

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

const orderIsRight = 'The rules had the expected order when Fleet last looked. To look again, ';

/** `ufw` cannot move a rule, so the owner takes one out and puts it back at another place. Every rule that stands wrong is one round. */
function describeOrderFix(database: Reader, target: typeof machine.$inferSelect): Resolution {
  const saved = readSavedAudit(database, target.id);
  const rules = readRules(database, target);
  const row = database
    .select()
    .from(expectedState)
    .where(and(eq(expectedState.machineId, target.id), eq(expectedState.checkKey, 'firewall_rules')))
    .get();
  const items = rules.map((rule) => ({ ...itemOfRule(rule), rule }));
  const [pair] = findSwapped(items, readExpected(row) ?? []);
  if (!pair) return { reason: orderIsRight + adviceFor(target) };
  const [first, second] = pair;
  const between = items.filter((item) => item !== second);
  const after = between.flatMap((item) => (item === first ? [second, first] : [item]));
  const [present, rulesBetween, rulesAfter] = [items, between, after].map((list) => list.map(({ rule }) => rule)) as [
    UfwRule[],
    UfwRule[],
    UfwRule[],
  ];
  const nameOf = ({ rule }: { rule: UfwRule }) => `"${showText(describeInWords([rule]))}"`;
  const reason = `${nameOf(second)} has to come before ${nameOf(first)}, because the first rule that fits counts`;
  const problem = findOrderProblem(database, target, {
    ...readKnownRules(database, target),
    rules: present,
    between: rulesBetween,
    after: rulesAfter,
    moved: second.rule,
  });
  if (problem) return { reason: `${reason}. But do not move it: ${problem}` };
  const insert = writeInsertCommand(second.rule);
  if (!insert)
    return { reason: `${reason}. Fleet cannot write the command for a rule like this. Move it on the machine` };
  return {
    reason:
      `${reason}. Fleet moves no rule, so do it on the machine: delete the rule that ${nameOf(second)}, and only that one. Then insert it again ` +
      `at the number of the rule that ${nameOf(first)}. If more rules are in the wrong place, the next check says so.${describeAge(target, saved)}`,
    commands: [listRulesCommand, deleteRuleCommand, insert],
  };
}

/** Commands go by what the machine said last, and nothing on it judges them again. */
const describeAge = (target: typeof machine.$inferSelect, saved: ReturnType<typeof readSavedAudit>) =>
  saved
    ? ` This goes by what the machine said at ${formatMoment(saved.seenAt)}. If a rule was changed since then, also by a command from here, ` +
      `do not run this yet: ${adviceFor(target)}, and start again`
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
    if (!target || !resolution.commands?.includes(reloadCommand)) return byHand(resolution.reason, resolution.commands);
    const reloadProblem = findReloadProblem(database, target, readKnownRules(database, target));
    if (reloadProblem) return byHand(reloadProblem);
    return byHand(
      `${resolution.reason}.${describeAge(target, readSavedAudit(database, machineId))}`,
      resolution.commands,
    );
  }
  const { change } = resolution;
  const ruleProblem =
    target && change.type === 'firewall_rules'
      ? findRuleProblem(database, target, { change, ...readKnownRules(database, target) })
      : null;
  if (ruleProblem) return byHand(ruleProblem);
  if (target?.isCentral) {
    const { reason, commands } = describeForCentral(database, target, change, settings);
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

/** For commands all that the machine said last, and not what is kept from before when it could not tell. */
function readRules(database: Reader, { id, isCentral }: typeof machine.$inferSelect): UfwRule[] {
  if (!isCentral) {
    return readUfwRules(
      database.select().from(firewallState).where(eq(firewallState.machineId, id)).get()?.rules ?? [],
    );
  }
  const audit = readSavedAudit(database, id)?.audit;
  const answer = audit && readAuditCheck(audit, 'firewall.ufw_rules');
  return answer && 'value' in answer ? answer.value.rules : [];
}

function readKnownRules(database: Reader, target: typeof machine.$inferSelect): KnownRules {
  const audit = readSavedAudit(database, target.id)?.audit ?? null;
  const answer = audit && readAuditCheck(audit, 'firewall.ufw_rules');
  const files = answer && 'value' in answer ? Object.keys(answer.value.other_files_sha256) : [];
  const open = readOpenDifferences(database, target.id, 'firewall_rules').map(({ id }) => id);
  return {
    rules: readRules(database, target),
    audit,
    changedFiles: files.filter((file) => open.includes(itemOfFile(file, null).id)).map(showText),
  };
}

function describeForCentral(
  database: Reader,
  target: typeof machine.$inferSelect,
  change: MachineChange,
  settings: AccessSettings,
) {
  const { reason, commands } = describeCentralFix(change, settings.FLEET_ADMIN_USER);
  const age = change.type === 'firewall_rules' ? describeAge(target, readSavedAudit(database, target.id)) : '';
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
    remove === null || !target
      ? []
      : groupRules(readRules(database, target)).find(({ mark }) => mark === remove)?.rules;
  const gone = { ok: false, problem: 'This rule is not there any more. Load the page again' } as const;
  if (!target) return gone;
  // Without the rules the page still shows those from before, and nobody can say whether this one is there.
  const unknown = target.isCentral
    ? findUnknownFact(database, target, readSavedAudit(database, target.id)?.audit ?? null)
    : null;
  if (unknown) return { ok: false, problem: unknown };
  if (!removed) return gone;
  if (!add && removed.length === 0) return { ok: false, problem: 'There is nothing to change' };
  const change: RuleChange = { type: 'firewall_rules', add: add ? [add] : [], remove: removed };
  const problem = findRuleProblem(database, target, { change, ...readKnownRules(database, target) });
  if (problem) return { ok: false, problem };
  if (target.isCentral) {
    return {
      ok: true,
      start: { kind: 'by_hand', ...describeForCentral(database, target, change, options.settings) },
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
