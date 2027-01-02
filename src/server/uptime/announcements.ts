import { and, eq, gt, inArray, isNull, ne } from 'drizzle-orm';
import { z } from 'zod';
import { addressFamilyLabels, describeMonitorTarget, idSchema, wordOutage } from '../../shared';
import type { Reader, Transaction } from '../database/connection';
import { incident, job, machine, monitor, monitorState } from '../database/schema';
import { listBusyMachines } from '../machines/checkedMachines';
import { notify } from '../notifications/notify';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import { findMachineOfRun } from '../updatesOfMachines/updateRun';
import { describeDuration } from './describeDuration';
import { isConfirming } from './judgeMonitor';

const minute = 60_000;
/** A service needs a moment after a job before it answers again. */
const quietAfterJobMilliseconds = 2 * minute;
/** So that one message can name the whole machine, when its monitors fail a few seconds apart. */
const longestHoldMilliseconds = 75_000;
/** After this the message says what works again and what does not, instead of waiting for the last one. */
const longestReturnMilliseconds = 5 * minute;

const settingKey = 'uptime_announcements';
/** An outage that the owner has a message about, until the message that it is over. */
const announcementSchema = z.object({
  /** Of its first incident. */
  key: z.string(),
  /** Set when the message was about all monitors of a machine. */
  machineId: idSchema.nullable(),
  startedAt: z.number(),
  monitorIds: z.array(idSchema),
  incidentIds: z.array(idSchema),
});
type Announcement = z.infer<typeof announcementSchema>;

type Monitor = typeof monitor.$inferSelect;
type Incident = typeof incident.$inferSelect;

const readAnnouncements = (database: Reader) =>
  readSavedSetting(database, settingKey, z.array(announcementSchema)) ?? [];

export const isAnnounced = (database: Reader, incidentId: string) =>
  readAnnouncements(database).some(({ incidentIds }) => incidentIds.includes(incidentId));

/** The machines whose monitors raise no alert now, because Fleet itself works on them. */
function listQuietMachines(database: Reader, now: Date): Set<string> {
  const quiet = listBusyMachines(database);
  const updating = findMachineOfRun(database);
  if (updating) quiet.add(updating);
  const recent = database
    .select({ machineId: job.machineId })
    .from(job)
    .where(gt(job.finishedAt, new Date(now.getTime() - quietAfterJobMilliseconds)))
    .all();
  const resting = database.select({ machineId: machine.id }).from(machine).where(ne(machine.lifecycle, 'active')).all();
  for (const { machineId } of [...recent, ...resting]) if (machineId) quiet.add(machineId);
  return quiet;
}

/** Why a monitor raises no alert now. */
export function readPauses(database: Reader, now = new Date()) {
  const quiet = listQuietMachines(database, now);
  return ({ pausedUntil, machineId }: Pick<Monitor, 'pausedUntil' | 'machineId'>): 'owner' | 'machine' | null => {
    if (pausedUntil && pausedUntil > now) return 'owner';
    return machineId && quiet.has(machineId) ? 'machine' : null;
  };
}

/**
 * Puts one message in the outbox for each outage and one for its end. Works from what is saved, so an outage that began during a pause is
 * reported when the pause ends, and one that was over by then never is.
 */
export function announceOutages(transaction: Transaction, now = new Date()) {
  const before = readAnnouncements(transaction);
  const monitors = transaction.select().from(monitor).where(eq(monitor.enabled, true)).all();
  const byId = new Map(monitors.map((one) => [one.id, one]));
  const open = transaction.select().from(incident).where(isNull(incident.endedAt)).all();
  const followed = before.map((announcement) => addLaterIncidents(announcement, open));
  const going = followed.flatMap((announcement) => followAnnouncement(transaction, announcement, byId, now));
  const added = announceNew(transaction, { monitors, open, going, now });
  const after = [...going, ...added];
  if (JSON.stringify(after) !== JSON.stringify(before)) writeSavedSetting(transaction, settingKey, after);
}

/** The other address family of a monitor, or a monitor that failed again before all were back, belongs to the same outage. */
function addLaterIncidents(announcement: Announcement, open: readonly Incident[]): Announcement {
  const later = open.filter(
    ({ id, monitorId }) => announcement.monitorIds.includes(monitorId) && !announcement.incidentIds.includes(id),
  );
  return { ...announcement, incidentIds: [...announcement.incidentIds, ...later.map(({ id }) => id)] };
}

function followAnnouncement(
  transaction: Transaction,
  announcement: Announcement,
  byId: ReadonlyMap<string, Monitor>,
  now: Date,
): Announcement[] {
  const incidents = transaction.select().from(incident).where(inArray(incident.id, announcement.incidentIds)).all();
  const ended = incidents.flatMap(({ endedAt }) => (endedAt ? [endedAt.getTime()] : []));
  const lasting = incidents.filter(({ endedAt }) => endedAt === null);
  // All of its monitors were deleted or switched off.
  if (incidents.length === 0 || announcement.monitorIds.every((id) => !byId.has(id))) return [];
  const { machineId, startedAt, key } = announcement;
  const tell = (kind: 'up' | 'part', title: string, body: string) =>
    notify(transaction, {
      dedupeKey: `monitor-${kind}:${key}`,
      kind: 'recovery',
      severity: null,
      machineId,
      title,
      body,
    });
  const names = announcement.monitorIds.flatMap((id) => byId.get(id)?.name ?? []);
  const subject = machineId === null ? names.join(', ') : `The monitors of ${nameOfMachine(transaction, machineId)}`;
  if (lasting.length === 0) {
    const duration = describeDuration(Math.max(...ended) - startedAt);
    const partly = listPartial(transaction, announcement.monitorIds);
    const [first] = announcement.monitorIds.flatMap((id) => byId.get(id) ?? []);
    const { isOver, lasted } = wordOutage(first ?? { expect: 'up' });
    tell(
      'up',
      `${subject} ${machineId === null ? isOver : 'work again'}`,
      `${lasted === 'open' ? 'Open' : 'Down'} for ${duration}.${partly.length > 0 ? ` It still fails from ${partly.join(', ')}` : ''}`,
    );
    return [];
  }
  const down = new Set(lasting.map(({ monitorId }) => monitorId));
  const back = announcement.monitorIds.filter((id) => !down.has(id));
  const isReturnOver = ended.length > 0 && now.getTime() - Math.min(...ended) > longestReturnMilliseconds;
  if (machineId === null || back.length === 0 || !isReturnOver) return [announcement];
  const nameOf = (id: string) => byId.get(id)?.name ?? '';
  const still = [...down].map(nameOf).join(', ');
  tell('part', `${subject} work again in part`, `Works again: ${back.map(nameOf).join(', ')}. Still down: ${still}`);
  // Each of the others gets a message of its own when it is back.
  return [...down].map((id) => {
    const own = lasting.filter(({ monitorId }) => monitorId === id);
    return {
      key: own[0]?.id ?? key,
      machineId: null,
      startedAt,
      monitorIds: [id],
      incidentIds: own.map((entry) => entry.id),
    };
  });
}

const nameOfMachine = (database: Reader, machineId: string) =>
  database.select({ name: machine.name }).from(machine).where(eq(machine.id, machineId)).get()?.name ??
  'a machine without a name';

const listPartial = (database: Reader, monitorIds: string[]): string[] => [
  ...new Set(
    database
      .select({ failing: monitorState.locationsFailing })
      .from(monitorState)
      .where(and(inArray(monitorState.monitorId, monitorIds), eq(monitorState.state, 'partial')))
      .all()
      .flatMap(({ failing }) => failing)
      .map((machineId) => nameOfMachine(database, machineId)),
  ),
];

interface NewOutages {
  monitors: readonly Monitor[];
  open: readonly Incident[];
  going: readonly Announcement[];
  now: Date;
}

function announceNew(transaction: Transaction, { monitors, open, going, now }: NewOutages): Announcement[] {
  const findPause = readPauses(transaction, now);
  const known = new Set(going.flatMap(({ monitorIds }) => monitorIds));
  const loud = monitors.filter((one) => findPause(one) === null);
  const incidentsOf = (id: string) => open.filter(({ monitorId }) => monitorId === id);
  const states = transaction.select().from(monitorState).all();
  // One that no place can see any more is not told for the first time.
  const isDownNow = ({ monitorId, addressFamily }: Incident) =>
    states.some(
      (state) => state.monitorId === monitorId && state.addressFamily === addressFamily && state.state === 'down',
    );
  const fresh = loud.filter(({ id }) => !known.has(id) && incidentsOf(id).some(isDownNow));
  const isConfirmingNow = ({ id }: Monitor) =>
    states.some((state) => state.monitorId === id && isConfirming(state)) && incidentsOf(id).length === 0;
  const added: Announcement[] = [];
  const announce = (covered: Monitor[], machineId: string | null, isEvery = true) => {
    const incidents = covered.flatMap(({ id }) => incidentsOf(id).filter(isDownNow));
    const [first] = incidents;
    const [target] = covered;
    if (!first || !target) return;
    const startedAt = Math.min(...incidents.map((one) => one.startedAt.getTime()));
    added.push({
      key: first.id,
      machineId,
      startedAt,
      monitorIds: covered.map(({ id }) => id),
      incidentIds: incidents.map(({ id }) => id),
    });
    notify(transaction, {
      dedupeKey: `monitor-down:${first.id}`,
      kind: 'finding',
      // None, so that it is sent at once. A machine is only at `warning` for it, and a warning would wait for the daily summary.
      severity: null,
      machineId: target.machineId,
      title: machineId
        ? `All ${covered.length} monitors of ${nameOfMachine(transaction, machineId)}${isEvery ? '' : ' that expect a response'} are down`
        : `${target.name} ${wordOutage(target).is}`,
      body: covered
        .map((one) => describeOutage(one, incidentsOf(one.id).filter(isDownNow), machineId !== null))
        .join('\n'),
    });
  };
  for (const machineId of new Set(fresh.map((one) => one.machineId))) {
    const isOwn = (one: Monitor) => one.machineId === machineId;
    // A port that should be closed is fine on a machine that is gone, so it says nothing about the whole machine.
    const isForAnswer = ({ expect }: Monitor) => expect !== 'closed';
    fresh.filter((one) => isOwn(one) && !isForAnswer(one)).forEach((one) => announce([one], null));
    const ownFresh = fresh.filter((one) => isOwn(one) && isForAnswer(one));
    const siblings = machineId === null ? [] : loud.filter((one) => isOwn(one) && isForAnswer(one));
    const others = siblings.filter((one) => !ownFresh.includes(one));
    if (machineId !== null && ownFresh.length > 1 && others.length === 0) {
      announce(ownFresh, machineId, loud.filter(isOwn).every(isForAnswer));
      continue;
    }
    const age = (one: Monitor) =>
      now.getTime() - Math.min(...incidentsOf(one.id).map((entry) => entry.startedAt.getTime()));
    const canBecomeAll = others.length > 0 && others.every(isConfirmingNow);
    // With a limit, so that one that is set to fail many times does not hold up the others.
    if (canBecomeAll && ownFresh.every((one) => age(one) < longestHoldMilliseconds)) continue;
    ownFresh.forEach((one) => announce([one], null));
  }
  return added;
}

function describeOutage(target: Monitor, incidents: readonly Incident[], isNamed: boolean): string {
  const families = incidents.map(
    ({ addressFamily, cause, locationsFailing }) =>
      `${addressFamilyLabels[addressFamily]}: ${cause ?? 'No response'}, from ${locationsFailing.join(', ')}`,
  );
  return `${isNamed ? `${target.name}. ` : ''}${describeMonitorTarget(target)}. ${families.join('. ')}`;
}

/** After the owner changed, switched off or deleted a monitor: what was known says nothing any more, and no message follows. */
export function forgetMonitor(transaction: Transaction, monitorId: string, now = new Date()) {
  transaction
    .update(incident)
    .set({ endedAt: now })
    .where(and(eq(incident.monitorId, monitorId), isNull(incident.endedAt)))
    .run();
  transaction.delete(monitorState).where(eq(monitorState.monitorId, monitorId)).run();
  const before = readAnnouncements(transaction);
  const own = new Set(
    transaction
      .select({ id: incident.id })
      .from(incident)
      .where(eq(incident.monitorId, monitorId))
      .all()
      .map(({ id }) => id),
  );
  const after = before
    .map((one) => ({
      ...one,
      monitorIds: one.monitorIds.filter((id) => id !== monitorId),
      incidentIds: one.incidentIds.filter((id) => !own.has(id)),
    }))
    .filter(({ monitorIds }) => monitorIds.length > 0);
  if (before.some(({ monitorIds }) => monitorIds.includes(monitorId)))
    writeSavedSetting(transaction, settingKey, after);
}
