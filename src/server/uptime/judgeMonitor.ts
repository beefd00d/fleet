import type { AddressFamily, MonitorState, PlaceResult } from '../../shared';

export interface EarlierState {
  state: MonitorState;
  failuresInARow: number;
  /** It was found to be down, and nothing has shown since that it works again. */
  hasOpenIncident: boolean;
  /** The owner has a message about it. */
  isTold: boolean;
  /** A place knew something about it in the last minutes, so its failures still count. */
  isRecent: boolean;
  /** The ids of the places from which it failed. */
  locationsFailing: readonly string[];
}

export interface Judgement {
  state: MonitorState;
  failuresInARow: number;
  /** The places from which it fails now. */
  failing: Pick<PlaceResult, 'machineId' | 'placeName'>[];
  /** What most of the failing places say, for the owner. Null when none fails. */
  cause: string | null;
}

/**
 * What the places found together. Those that could not check do not count. More than half must fail before it counts as a failure, and one
 * place alone decides only when it is the only one that can check at all: a fault near one place must raise no alarm.
 */
export function judgeMonitor(
  results: readonly PlaceResult[],
  earlier: EarlierState | undefined,
  failuresBeforeAlert: number,
): Judgement {
  const able = results.filter(({ excludedBy }) => excludedBy === null);
  const known = able.filter(({ ok }) => ok !== null);
  const failing = known.filter(({ ok }) => ok === false);
  // They saw the outage and cannot look now, for whatever reason. That must not end it, so they count as they did last. But nobody has to hear
  // of an outage for the first time when every place that can look says that it works.
  const canKeep = earlier?.hasOpenIncident && (earlier.isTold || known.length === 0 || failing.length > 0);
  const lost = results.filter(
    ({ ok, excludedBy, machineId }) =>
      ok === null && excludedBy !== 'name' && canKeep && earlier.locationsFailing.includes(machineId),
  );
  const places = [...failing, ...lost].map(({ machineId, placeName }) => ({ machineId, placeName }));
  const cause = findMostCommon(failing.flatMap(({ error }) => (error ? [error] : [])));
  const failuresBefore = earlier?.failuresInARow ?? 0;
  if (known.length === 0) {
    // Otherwise Fleet would look every 30 seconds until a place is back, and one failure then would be enough for an alert.
    const failuresInARow = !earlier?.hasOpenIncident && earlier?.isRecent ? failuresBefore : 0;
    return { state: 'unknown', failuresInARow, failing: places, cause: null };
  }
  if (lost.length > 0 && places.length * 2 > known.length + lost.length) {
    return { state: 'down', failuresInARow: failuresBefore + 1, failing: places, cause };
  }
  if (failing.length === 0) return { state: 'up', failuresInARow: 0, failing: [], cause: null };
  const isAloneByChance = known.length === 1 && able.length > 1;
  // A place that falls silent during an outage must not end it.
  if (isAloneByChance && earlier?.hasOpenIncident) {
    return { state: 'down', failuresInARow: failuresBefore + 1, failing: places, cause };
  }
  if (isAloneByChance || failing.length * 2 <= known.length) {
    return { state: 'partial', failuresInARow: 0, failing: places, cause };
  }
  const failuresInARow = failuresBefore + 1;
  if (failuresInARow >= failuresBeforeAlert) return { state: 'down', failuresInARow, failing: places, cause };
  // As before, until the next look confirms it.
  return { state: earlier?.state ?? 'unknown', failuresInARow, failing: places, cause };
}

function findMostCommon(texts: string[]): string | null {
  const counts = new Map<string, number>();
  texts.forEach((text) => counts.set(text, (counts.get(text) ?? 0) + 1));
  return [...counts].sort(([, first], [, second]) => second - first)[0]?.[0] ?? null;
}

/** Whether another look should come soon, because most places failed and that is not confirmed yet. */
export const isConfirming = ({ state, failuresInARow }: Pick<EarlierState, 'state' | 'failuresInARow'>) =>
  state !== 'down' && failuresInARow > 0;

/**
 * Why no place checks this family while the other one is checked, or null. Only the name itself can end an outage: then it has no such address
 * any more. Places that cannot use the family say nothing about the name.
 */
export function findAbsence(results: readonly PlaceResult[], family: AddressFamily): PlaceResult['excludedBy'] {
  const own = results.filter((result) => result.family === family);
  const isOtherChecked = results.some((result) => result.family !== family && result.excludedBy === null);
  if (!isOtherChecked || own.some(({ excludedBy }) => excludedBy === null)) return null;
  return own.some(({ excludedBy }) => excludedBy === 'name') ? 'name' : 'place';
}
