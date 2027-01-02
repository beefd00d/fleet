import { isIP } from 'node:net';
import { and, eq, gt, like, or } from 'drizzle-orm';
import { z } from 'zod';
import { defaultSshPort, fleetSshPort, isProxmoxNode, readAuditCheck } from '../../shared';
import { isSetupOpening } from '../checks/breakIn';
import { readActual } from '../checks/compare';
import { isOpeningToInternet, isReachable, listPortsOfRule } from '../checks/judges/ssh';
import { placeOf, portId, type Observation, type Subject } from '../checks/observation';
import type { Database, Reader } from '../database/connection';
import { event, snapshot, type checkResult } from '../database/schema';
import { publicSshClosed, readLockdownState } from './lockdownState';

/**
 * Whether public SSH of a machine was ever closed: the ports 22 and 5822, open to the whole internet. Other ports, smaller openings and what
 * the owner accepted play no part in it. It only chooses words, and in doubt it is `closed_before`.
 *
 * `not_seen`: no check could look yet. `unknown`: not even that can be told, which counts as if it was closed.
 */
export type PublicSshHistory = 'closed_before' | 'never_closed' | 'not_seen' | 'unknown';

/** The row of `snapshot` that keeps it. Once it says `closed_before`, nothing can change that. */
const historyKey = 'public_ssh_history';
const historySchema = z.object({
  history: z.enum(['closed_before', 'never_closed', 'not_seen']),
  /** What each sign said last. Missing in a row that an earlier build saved, which judged by other rules. */
  signs: z.record(z.string(), z.enum(['open', 'closed'])).optional(),
  /** Since it was `never_closed`, the finding about public SSH says for both checks that SSH listens on port 22. */
  saysListening: z.boolean().default(false),
  /** When the last lockdown was confirmed, as the machine says, or `none`. Null while it did not say it. */
  lockdownMark: z.string().nullable().default(null),
  /** When each address last gave no answer at all on these ports, while that is so. */
  silentAt: z.record(z.string(), z.iso.datetime()).default({}),
  /**
   * A check found SSH closed while the undo of a change was armed: when the state that it goes back to was saved. What the check found does not
   * count if the machine then says that it went back to exactly that state.
   */
  waitingFor: z.string().nullable().default(null),
  /** What a job took back when it began to close public SSH. Any check after that drops it. */
  historyBeforeClosing: z.enum(['closed_before', 'never_closed', 'not_seen']).nullable().default(null),
});
type SavedRow = z.infer<typeof historySchema> & { fetchedAt: Date };
type Signs = Map<string, 'open' | 'closed'>;
const noMark = 'none';

/** `last_run` of `fleet-rollback` after an undo that put everything back, of a change that nobody had confirmed. Older ones do not say the last. */
const undoneSchema = z.object({
  saved_at: z.iso.datetime(),
  result: z.literal('restored'),
  was_unconfirmed: z.literal(true),
});

/**
 * Before this row existed: how the event began when the finding about public SSH ended, or the one about port 22, which ends with the
 * lockdown.
 */
const closedAgainMessages = [
  'As expected again, Public SSH is closed%',
  'As expected again, SSH listens only on its own port:%SSH listens on port 22',
  'As expected again, SSH listens only on its own port:%SSH listens on port 22;%',
];

const emptyRow: z.infer<typeof historySchema> & { fetchedAt?: undefined } = {
  history: 'not_seen',
  lockdownMark: null,
  saysListening: false,
  silentAt: {},
  waitingFor: null,
  historyBeforeClosing: null,
};

function saveRow(
  database: Pick<Database, 'insert'>,
  machineId: string,
  payload: z.infer<typeof historySchema>,
  fetchedAt: Date,
) {
  const values = { payload, fetchedAt };
  database
    .insert(snapshot)
    .values({ machineId, integration: historyKey, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}

function readSaved(database: Reader, machineId: string): SavedRow | null {
  const row = database
    .select({ payload: snapshot.payload, fetchedAt: snapshot.fetchedAt })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, historyKey)))
    .get();
  const saved = historySchema.safeParse(row?.payload).data;
  return row && saved ? { ...saved, fetchedAt: row.fetchedAt } : null;
}

export function readPublicSshHistory(database: Reader, machineId: string): PublicSshHistory {
  return readSaved(database, machineId)?.history ?? 'unknown';
}

/** The addresses of which a check from outside got no answer on the ports of SSH at its last try, with the time. */
export const readSilentAddresses = (database: Reader, machineId: string): ReadonlyMap<string, Date> =>
  new Map(
    Object.entries(readSaved(database, machineId)?.silentAt ?? {}).map(([address, at]) => [address, new Date(at)]),
  );

/**
 * Brings that up to date with one look. An address where not both ports were tried keeps what was known. Silence counts only when the
 * machine itself answered in the same check, because one that is off is silent too.
 */
function updateSilentAddresses(
  saved: SavedRow | null,
  { audit, outside, now }: PublicSshCheck,
): Record<string, string> {
  const silentAt = new Map(Object.entries(saved?.silentAt ?? {}));
  const answers = outside.answers.filter(({ port }) => setupPorts.includes(port));
  for (const address of new Set(answers.map((answer) => answer.address))) {
    const ofAddress = answers.filter((answer) => answer.address === address);
    if (ofAddress.some(({ answer }) => answer !== 'silent')) silentAt.delete(address);
    else if (ofAddress.length === setupPorts.length && 'sections' in audit) silentAt.set(address, now.toISOString());
  }
  return Object.fromEntries(silentAt);
}

const hasClosedItSince = (database: Reader, machineId: string, since: Date) =>
  database
    .select({ id: event.id })
    .from(event)
    .where(and(eq(event.machineId, machineId), eq(event.type, publicSshClosed), gt(event.createdAt, since)))
    .limit(1)
    .get() !== undefined;

const hasClosedEvent = (database: Reader, machineId: string) =>
  database
    .select({ id: event.id })
    .from(event)
    .where(
      and(
        eq(event.machineId, machineId),
        or(
          eq(event.type, publicSshClosed),
          and(
            eq(event.type, 'check_changed'),
            or(...closedAgainMessages.map((message) => like(event.message, message))),
          ),
        ),
      ),
    )
    .limit(1)
    .get() !== undefined;

type PreviousResult = typeof checkResult.$inferSelect | undefined;
type PublicSshCheck = Pick<Subject, 'machine' | 'roleCode' | 'audit' | 'outside' | 'now'>;

const setupPorts = [defaultSshPort, fleetSshPort];
const families = ['ipv4', 'ipv6'] as const;
const signOfRule = (port: number, family: string) => `rule ${port} ${family}`;
const signOfListening = (port: number) => `listening ${port}`;

/**
 * What this check says about each port of the setup: the rules of the firewall, whether SSH listens, and each address that was tried. What it
 * could not read or try is not in it. Without an answer of the machine nothing is, because a machine that restarts is silent too.
 */
function readSigns({ audit, machine, outside }: PublicSshCheck): Signs {
  const signs: Signs = new Map();
  if (!('sections' in audit)) return signs;
  const openings = readAuditCheck(audit, 'firewall.ssh_openings');
  const listening = readAuditCheck(audit, 'ssh.listening');
  for (const port of setupPorts) {
    if (openings.status === 'known') {
      for (const family of families) {
        const isOpen = openings.value.some(
          ({ family: ofRule, source, ports }) =>
            ofRule === family &&
            source === null &&
            listPortsOfRule(ports).some((entry) => entry === port || entry === 'any'),
        );
        // At home the router keeps the internet away over IPv4, whatever the rules say.
        if (isOpeningToInternet({ family, source: null }, machine))
          signs.set(signOfRule(port, family), isOpen ? 'open' : 'closed');
      }
    }
    if (listening.status === 'known') {
      const isOpen = listening.value.some((entry) => entry.port === port && isReachable(entry.scope));
      signs.set(signOfListening(port), isOpen ? 'open' : 'closed');
    }
  }
  for (const answer of outside.answers.filter(({ port }) => setupPorts.includes(port)))
    signs.set(placeOf(answer), answer.answer === 'open' ? 'open' : 'closed');
  return signs;
}

/** The signs of the rules for the ports of a finding. */
const listRuleSigns = (itemId: string) =>
  setupPorts.flatMap((port) =>
    families
      .filter((family) => [port, 'any'].some((one) => itemId === `${portId('tcp', one)}|${family}`))
      .map((family) => signOfRule(port, family)),
  );

/** SSH answers on a port although the machine says that nothing lets it in there, so somebody can have closed it. */
const contradictsItself = (signs: Signs, { outside }: PublicSshCheck) =>
  outside.answers.some(
    ({ port, family, answer }) =>
      answer === 'open' &&
      [signOfRule(port, family), signOfListening(port)].some((sign) => signs.get(sign) === 'closed'),
  );

const isPort22Closed = (signs: Signs) =>
  [...signs].some(
    ([sign, state]) =>
      state === 'closed' &&
      // The one for listening, and that of each address.
      (sign.endsWith(` ${defaultSshPort}`) || families.some((family) => sign === signOfRule(defaultSshPort, family))),
  );

const isPort22Open = (items: readonly { id: string; value: string }[]) =>
  items.some(
    ({ id, value }) =>
      isSetupOpening({ key: 'ssh_public_ports', id, actual: value }) && !id.startsWith(portId('tcp', fleetSshPort)),
  );

/** What a result of a version without this row saw open. */
const readOldSigns = (previous: NonNullable<PreviousResult>): Signs =>
  new Map(
    readActual(previous)
      .items.flatMap(({ answeredAt = [] }) => answeredAt)
      .map((place) => [place, 'open']),
  );

/** For an address that was never tried: closed when every other one of its family was silent on this port. */
function readOtherAddresses(signs: Signs, place: string): 'closed' | undefined {
  const [address = '', port = ''] = place.split(' ');
  if (!isIP(address)) return undefined;
  const others = [...signs].filter(([sign]) => {
    const [other = '', otherPort] = sign.split(' ');
    return otherPort === port && isIP(other) === isIP(address);
  });
  return others.length > 0 && others.every(([, state]) => state === 'closed') ? 'closed' : undefined;
}

/**
 * For a job that is about to close public SSH. It counts as closed from now on, unless the job sees the undo. When it was judged last stays as
 * it is, because a check compares that with the end of the job.
 */
export function saveClosing(database: Reader & Pick<Database, 'insert'>, machineId: string, now = new Date()) {
  const saved = readSaved(database, machineId);
  const { fetchedAt = now, ...kept } = saved ?? emptyRow;
  saveRow(database, machineId, { ...kept, history: 'closed_before', historyBeforeClosing: kept.history }, fetchedAt);
}

/** For such a job after it saw that the machine has undone all of it. The next check asks the machine for the same. */
export function takeBackClosing(database: Reader & Pick<Database, 'insert'>, machineId: string) {
  const saved = readSaved(database, machineId);
  if (!saved?.historyBeforeClosing) return;
  const { fetchedAt, historyBeforeClosing: history, ...kept } = saved;
  saveRow(database, machineId, { ...kept, history, historyBeforeClosing: null }, fetchedAt);
}

/**
 * Judges it again from a new check of `ssh_public_ports`, and saves it. `never_closed` is one unbroken row of checks that all found port 22
 * open, from the first one on. One sign that ever changed between open and closed ends it for good. `reopened` has the IDs of openings that
 * are there again, or that somebody closed since the check before, whatever the result before says. `saysListening`: see the saved row.
 *
 * A lockdown that is not confirmed yet closes SSH for some minutes. While its undo is armed, a check that would end `never_closed` decides
 * nothing (`isWaiting`). The next one does, and only an undo that the machine has recorded keeps the row unbroken.
 */
export function updatePublicSshHistory(
  database: Reader & Pick<Database, 'insert'>,
  check: PublicSshCheck,
  { found, previous }: { found: Observation; previous: PreviousResult },
): {
  history: PublicSshHistory;
  reopened: ReadonlySet<string>;
  saysListening: boolean;
  isWaiting: boolean;
  /** Whether the rules of the firewall keep the internet away from what the finding with this ID is about. */
  isRuleClosed: (itemId: string) => boolean;
  /** The same, and at the check before they did not. */
  hasRuleClosed: (itemId: string) => boolean;
} {
  const { machine, roleCode, audit, now } = check;
  const { id } = machine;
  const saved = readSaved(database, id);
  const answer = 'sections' in audit ? readAuditCheck(audit, 'recovery.lockdown') : null;
  const lockdown = answer?.status === 'known' ? answer.value : null;
  const mark = lockdown && ((lockdown.locked_down ? lockdown.confirmed_at : null) ?? noMark);
  const undoAnswer = 'sections' in audit ? readAuditCheck(audit, 'recovery.undo') : null;
  const undo = undoAnswer?.status === 'known' ? undoAnswer.value : null;
  const undone = undoneSchema.safeParse(undo?.last_run).data;
  // The copy for `fleet-restore-ssh` stays after an undo, and has the same time as the state that it was made of.
  const isUndone = (savedAt: string | null) => savedAt !== null && savedAt === undone?.saved_at;
  const isUnmarked =
    lockdown !== null &&
    !lockdown.locked_down &&
    (lockdown.restore_goes_back_to === null || isUndone(lockdown.restore_goes_back_to));
  const armedAt = undo?.armed && lockdown?.locked_down === false ? undo.saved_at : null;
  const waitedFor = saved?.waitingFor ?? null;
  const isWaitOver = waitedFor !== null && 'sections' in audit && armedAt !== waitedFor;
  const wasKept = isWaitOver && !isUndone(waitedFor);
  const savedState = readLockdownState(database, id);

  const before: Signs = saved?.signs
    ? new Map(Object.entries(saved.signs))
    : previous
      ? readOldSigns(previous)
      : new Map();
  const signs = readSigns(check);
  const changed = [...signs].filter(([sign, state]) => {
    const earlier = before.get(sign) ?? readOtherAddresses(before, sign);
    return earlier !== undefined && earlier !== state;
  });
  // SSH that starts on 5822 while port 22 was open all the time is a step of the setup.
  const hasBroken = changed.some(([sign, state]) => state === 'closed' || !sign.split(' ').includes(`${fleetSshPort}`));
  // From a version that judged by other rules, or that had none: only a result with port 22 open speaks for it.
  const isUnprovenStart = !saved?.signs && previous !== undefined && !isPort22Open(readActual(previous).items);

  const openBefore = previous ? readActual(previous).items.filter((item) => isPort22Open([item])) : [];
  const hasEnded =
    !isPort22Open(found.items) && found.problem === null && !openBefore.some((item) => found.cannotTell?.(item));

  const judge = (): z.infer<typeof historySchema>['history'] => {
    if (
      saved?.history === 'closed_before' ||
      wasKept ||
      hasBroken ||
      isUnprovenStart ||
      contradictsItself(signs, check) ||
      (lockdown !== null && !isUnmarked) ||
      (savedState?.isLockedDown && savedState.mayHaveChanged) ||
      hasClosedEvent(database, id)
    )
      return 'closed_before';
    if (saved?.signs && saved.history === 'never_closed') return hasEnded ? 'closed_before' : 'never_closed';
    // A node closes SSH with the firewall of Proxmox, which leaves no mark.
    if (isPort22Open(found.items)) return isUnmarked && !isProxmoxNode(roleCode) ? 'never_closed' : 'not_seen';
    return isPort22Closed(signs) ? 'closed_before' : 'not_seen';
  };
  const judged = judge();
  const isWaiting =
    armedAt !== null &&
    saved?.history !== 'closed_before' &&
    !wasKept &&
    (judged === 'closed_before' || armedAt === waitedFor);
  const history = isWaiting ? (saved?.history ?? 'not_seen') : judged;

  const saysListening =
    history === 'never_closed' ||
    (Boolean(saved?.saysListening) && !hasEnded && !changed.some(([sign]) => sign === signOfListening(defaultSshPort)));

  const isLockedDownSince =
    saved !== null &&
    ((mark !== null &&
      mark !== noMark &&
      mark !== saved.lockdownMark &&
      (saved.lockdownMark !== null || saved.history !== 'closed_before')) ||
      (Boolean(lockdown?.locked_down) && saved.history !== 'closed_before') ||
      // Somebody opened a confirmed lockdown before any check saw it closed. Only the copy on the machine is left of it.
      (lockdown !== null &&
        !isUnmarked &&
        armedAt === null &&
        (saved.historyBeforeClosing ?? saved.history) === 'never_closed') ||
      hasClosedItSince(database, id, saved.fetchedAt));
  const openedSigns = new Set(changed.filter(([, state]) => state === 'open').map(([sign]) => sign));
  const isReopened = (item: Observation['items'][number]) =>
    isSetupOpening({ key: 'ssh_public_ports', id: item.id, actual: item.value }) &&
    (isLockedDownSince ||
      wasKept ||
      (item.answeredAt ?? []).some((place) => openedSigns.has(place)) ||
      setupPorts.some(
        (port) =>
          [portId('tcp', port), portId('tcp', 'any')].some((subject) => item.id.startsWith(`${subject}|`)) &&
          (openedSigns.has(signOfListening(port)) ||
            families.some((family) => item.id.endsWith(`|${family}`) && openedSigns.has(signOfRule(port, family)))),
      ));
  const reopened = new Set(found.items.filter(isReopened).map((item) => item.id));

  if (isWaiting) {
    // Without a result from before there are no signs yet, which is not the same as a row of a version that had none.
    const { fetchedAt = now, ...kept } = saved ?? { ...emptyRow, ...(!previous && { signs: {} }) };
    saveRow(database, id, { ...kept, waitingFor: armedAt }, fetchedAt);
  } else {
    const row = {
      history,
      signs: Object.fromEntries([...before, ...signs]),
      saysListening,
      silentAt: updateSilentAddresses(saved, check),
      lockdownMark: mark ?? saved?.lockdownMark ?? null,
      waitingFor: isWaitOver ? null : waitedFor,
      historyBeforeClosing: null,
    };
    saveRow(database, id, row, now);
  }
  // Open, or a machine that does not say whether it was locked down: nothing may sound harmless.
  const isDoubtful = history === 'not_seen' && (found.items.length > 0 || !isUnmarked || isProxmoxNode(roleCode));
  return {
    history: isDoubtful ? 'unknown' : history,
    reopened,
    saysListening: isWaiting ? Boolean(saved?.saysListening) : saysListening,
    isWaiting,
    isRuleClosed: (itemId) => listRuleSigns(itemId).some((sign) => signs.get(sign) === 'closed'),
    hasRuleClosed: (itemId) =>
      changed.some(([sign, state]) => state === 'closed' && listRuleSigns(itemId).includes(sign)),
  };
}
