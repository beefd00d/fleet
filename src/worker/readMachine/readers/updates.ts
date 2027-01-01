import { eq } from 'drizzle-orm';
import { updateState } from '../../../server/database/schema';
import { findSystem } from '../../../server/updatesOfMachines/systemSupport';
import {
  readAuditCheck,
  type AuditAnswer,
  type AuditCheckName,
  type AuditValue,
  type WaitingPackage,
} from '../../../shared';
import type { AuditReader } from '../auditReader';

const toDate = (moment: string | null | undefined) => (moment ? new Date(moment) : null);
/** The value also when a part of it is missing. */
const valueOf = <Value>(answer: AuditAnswer<Value>) => ('value' in answer ? answer.value : null);

/** The machine decides what it sends, and all of it goes to a page. */
const mostPackages = 2000;
const mostCharacters = 200;
const cut = (text: string) => text.slice(0, mostCharacters);

const keyOf = ({ name, isSecurity }: Pick<WaitingPackage, 'name' | 'isSecurity'>) => `${name} ${isSecurity}`;

/** A package that becomes a security update later has waited as one only since then. */
function listWaiting(found: AuditValue<'updates.waiting'>, known: WaitingPackage[], seenAt: Date): WaitingPackage[] {
  const firstSeen = new Map(known.map((entry) => [keyOf(entry), entry.firstSeenAt]));
  return found
    .map(({ name, installed, available, is_security: isSecurity }) => ({
      name: cut(name),
      installed: installed && cut(installed),
      available: cut(available),
      isSecurity,
      firstSeenAt: firstSeen.get(keyOf({ name: cut(name), isSecurity })) ?? seenAt.toISOString(),
    }))
    .toSorted((first, second) => Number(second.isSecurity) - Number(first.isSecurity));
}

const updateChecks = [
  'updates.waiting',
  'updates.lists',
  'updates.held',
  'updates.paid_plan',
  'updates.restart',
  'updates.automatic_run',
  'updates.release',
] as const satisfies AuditCheckName[];

/** Fills `update_state`. What the machine could not tell becomes null, never zero. */
export const updatesReader: AuditReader = {
  read: (transaction, { machine, audit, seenAt }) => {
    // A fleet-audit from before it looked for updates.
    if (updateChecks.every((name) => readAuditCheck(audit, name).status === 'missing')) return;
    const known = transaction.select().from(updateState).where(eq(updateState.machineId, machine.id)).get();
    const waiting = readAuditCheck(audit, 'updates.waiting');
    const listsRefreshedAt = toDate(valueOf(readAuditCheck(audit, 'updates.lists'))?.refreshed_at);
    const listed = listWaiting(valueOf(waiting) ?? [], known?.packages ?? [], seenAt);
    const listedKeys = new Set(listed.map(keyOf));
    // Kept while nobody can say that they are gone, because their waiting time would start again otherwise. Without lists nothing seems to wait.
    const packages =
      waiting.status === 'known' && listsRefreshedAt
        ? listed
        : [...listed, ...(known?.packages ?? []).filter((entry) => !listedKeys.has(keyOf(entry)))];
    const count = (isSecurity: boolean) =>
      waiting.status === 'known' ? listed.filter((entry) => entry.isSecurity === isSecurity).length : null;

    const restart = valueOf(readAuditCheck(audit, 'updates.restart'));
    const automaticRun = valueOf(readAuditCheck(audit, 'updates.automatic_run'));
    const newer = valueOf(readAuditCheck(audit, 'updates.release'))?.newer;
    const values = {
      securityCount: count(true),
      otherCount: count(false),
      packages: packages.slice(0, mostPackages),
      restartNeeded: restart?.needed ?? null,
      restartReasons: (restart?.reasons ?? []).slice(0, mostPackages).map(cut),
      restartNeededSince: restart?.needed
        ? (toDate(restart.since) ?? (known?.restartNeeded ? known.restartNeededSince : null) ?? seenAt)
        : null,
      listsRefreshedAt,
      lastAutoRunAt: toDate(automaticRun?.last_run_at),
      lastAutoResult: automaticRun?.result ?? null,
      lastAutoSuccessAt: toDate(automaticRun?.last_success_at) ?? known?.lastAutoSuccessAt ?? null,
      newRelease: newer ? cut(newer) : null,
      supportEnds: findSystem(audit)?.supportEnds ?? null,
      heldPackages: valueOf(readAuditCheck(audit, 'updates.held'))?.slice(0, mostPackages).map(cut) ?? null,
      paidPlanCount: valueOf(readAuditCheck(audit, 'updates.paid_plan'))?.security_count ?? null,
      checkedAt: seenAt,
    };
    transaction
      .insert(updateState)
      .values({ machineId: machine.id, ...values })
      .onConflictDoUpdate({ target: updateState.machineId, set: values })
      .run();
  },
};
