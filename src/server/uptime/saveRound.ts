import { and, eq, gt, isNotNull, isNull } from 'drizzle-orm';
import {
  addressFamilies,
  certificateWarningDays,
  wordOutage,
  type AddressFamily,
  type MonitorState,
  type PlaceResult,
} from '../../shared';
import type { Transaction } from '../database/connection';
import { incident, machine, monitor, monitorResult, monitorState } from '../database/schema';
import { recordEvent } from '../events/events';
import { formatMoment } from '../formatMoment';
import { notify } from '../notifications/notify';
import { announceOutages, isAnnounced } from './announcements';
import { saveExclusions } from './exclusions';
import { findAbsence, judgeMonitor } from './judgeMonitor';

const day = 86_400_000;
/** So long the failures of before still count while no place can check. */
const recentMilliseconds = 5 * 60_000;

type Monitor = typeof monitor.$inferSelect;

export interface MonitorRound {
  /** As it was when the round began. */
  monitor: Monitor;
  results: PlaceResult[];
}

/** Saves what one round found, with the states, the incidents and the messages that follow from it. */
export function saveRound(transaction: Transaction, rounds: readonly MonitorRound[], checkedAt: Date) {
  const monitors = new Map(
    transaction
      .select()
      .from(monitor)
      .all()
      .map((one) => [one.id, one]),
  );
  const machineIds = new Set(
    transaction
      .select({ id: machine.id })
      .from(machine)
      .all()
      .map(({ id }) => id),
  );
  // The owner can have changed or deleted it meanwhile, and a machine too.
  const valid = rounds
    .filter(({ monitor: { id, updatedAt } }) => {
      const now = monitors.get(id);
      return now?.enabled && now.updatedAt.getTime() === updatedAt.getTime();
    })
    .map(({ monitor: one, results }) => ({
      monitor: one,
      results: results.filter(({ machineId }) => machineIds.has(machineId)),
    }));
  for (const { monitor: one, results } of valid) {
    saveResults(transaction, one.id, results, checkedAt);
    addressFamilies
      .filter((family) => results.some((result) => result.family === family))
      .forEach((family) => saveFamily(transaction, one, { family, results, checkedAt }));
  }
  saveExclusions(
    transaction,
    new Map(valid.map((round) => [round.monitor.id, round.results])),
    new Set(monitors.keys()),
  );
  announceOutages(transaction, checkedAt);
}

function saveResults(transaction: Transaction, monitorId: string, results: readonly PlaceResult[], checkedAt: Date) {
  const rows = results
    .filter(({ excludedBy }) => excludedBy === null)
    .map(({ machineId, family, ok, statusCode, responseMs, error }) => ({
      monitorId,
      fromMachineId: machineId,
      addressFamily: family,
      ok,
      statusCode,
      responseMs,
      error,
      checkedAt,
    }));
  if (rows.length > 0) transaction.insert(monitorResult).values(rows).run();
}

interface FamilyRound {
  family: AddressFamily;
  results: readonly PlaceResult[];
  checkedAt: Date;
}

function saveFamily(transaction: Transaction, target: Monitor, { family, results, checkedAt }: FamilyRound) {
  const isRow = and(eq(monitorState.monitorId, target.id), eq(monitorState.addressFamily, family));
  const isOpen = and(eq(incident.monitorId, target.id), eq(incident.addressFamily, family), isNull(incident.endedAt));
  const earlier = transaction.select().from(monitorState).where(isRow).get();
  const open = transaction.select().from(incident).where(isOpen).get();
  const endIncident = () => {
    if (!open) return;
    transaction.update(incident).set({ endedAt: checkedAt }).where(isOpen).run();
    recordChange(transaction, target, wordOutage(target).isOver);
  };
  const absence = findAbsence(results, family);
  if (absence === 'name' || (absence === 'place' && !open)) {
    // It may have had this family before. Nothing will ever say that it works again.
    endIncident();
    transaction.delete(monitorState).where(isRow).run();
    return;
  }
  const own = results.filter((result) => result.family === family);
  const { state, failuresInARow, failing, cause } = judgeMonitor(
    own,
    earlier && {
      ...earlier,
      hasOpenIncident: open !== undefined,
      isTold: open !== undefined && isAnnounced(transaction, open.id),
      isRecent: wasKnownSince(transaction, target.id, family, new Date(checkedAt.getTime() - recentMilliseconds)),
    },
    target.failuresBeforeAlert,
  );
  const seenExpiry = own.find(({ certificateExpiresAt }) => certificateExpiresAt !== null)?.certificateExpiresAt;
  const certificateExpiresAt = seenExpiry ? new Date(seenExpiry) : (earlier?.certificateExpiresAt ?? null);
  const values = {
    state,
    stateSince: earlier?.state === state ? earlier.stateSince : checkedAt,
    failuresInARow,
    locationsFailing: failing.map(({ machineId }) => machineId),
    certificateExpiresAt,
    checkedAt,
  };
  transaction
    .insert(monitorState)
    .values({ monitorId: target.id, addressFamily: family, ...values })
    .onConflictDoUpdate({ target: [monitorState.monitorId, monitorState.addressFamily], set: values })
    .run();
  const isOver: readonly MonitorState[] = ['up', 'partial'];
  if (state === 'down' && !open) {
    transaction
      .insert(incident)
      .values({
        monitorId: target.id,
        addressFamily: family,
        startedAt: checkedAt,
        locationsFailing: failing.map(({ placeName }) => placeName),
        cause,
      })
      .run();
    recordChange(transaction, target, `${wordOutage(target).is}: ${cause ?? 'no response'}`);
  } else if (isOver.includes(state) && failuresInARow === 0) endIncident();
  if (seenExpiry) warnAboutCertificate(transaction, target, new Date(seenExpiry), checkedAt);
}

const wasKnownSince = (transaction: Transaction, monitorId: string, family: AddressFamily, since: Date) =>
  transaction
    .select({ id: monitorResult.id })
    .from(monitorResult)
    .where(
      and(
        eq(monitorResult.monitorId, monitorId),
        eq(monitorResult.addressFamily, family),
        gt(monitorResult.checkedAt, since),
        isNotNull(monitorResult.ok),
      ),
    )
    .limit(1)
    .get() !== undefined;

const recordChange = (transaction: Transaction, { name, machineId }: Monitor, change: string) =>
  recordEvent(transaction, {
    machineId,
    type: 'monitor_changed',
    message: `The monitor ${name} ${change}`,
    actor: 'fleet',
  });

/** Once for each certificate. A warning, so it comes with the daily summary. */
function warnAboutCertificate(
  transaction: Transaction,
  { id, name, machineId, target }: Monitor,
  expiresAt: Date,
  now: Date,
) {
  if (expiresAt.getTime() - now.getTime() > certificateWarningDays * day) return;
  notify(transaction, {
    dedupeKey: `monitor-certificate:${id}:${expiresAt.getTime()}`,
    kind: 'finding',
    severity: 'warning',
    machineId,
    title: `The certificate of ${name} ${expiresAt > now ? 'expires soon' : 'has expired'}`,
    body: `${target}: ${expiresAt > now ? 'expires' : 'expired'} on ${formatMoment(expiresAt)}`,
  });
}
