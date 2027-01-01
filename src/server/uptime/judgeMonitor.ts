import type { AddressFamily, MonitorState, PlaceResult } from '../../shared';

export interface EarlierState {
  state: MonitorState;
  failuresInARow: number;
  /** It was found to be down, and nothing has shown since that it works again. */
  hasOpenIncident: boolean;
}

export interface Judgement {
  state: MonitorState;
  failuresInARow: number;
  /** The names of the places from which it fails now. */
  failing: string[];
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
  const able = results.filter(({ isExcluded }) => !isExcluded);
  const known = able.filter(({ ok }) => ok !== null);
  const failing = known.filter(({ ok }) => ok === false);
  const names = failing.map(({ placeName }) => placeName);
  const cause = findMostCommon(failing.flatMap(({ error }) => (error ? [error] : [])));
  const failuresBefore = earlier?.failuresInARow ?? 0;
  if (known.length === 0) return { state: 'unknown', failuresInARow: failuresBefore, failing: [], cause: null };
  if (failing.length === 0) return { state: 'up', failuresInARow: 0, failing: [], cause: null };
  const isAloneByChance = known.length === 1 && able.length > 1;
  // A place that falls silent during an outage must not end it.
  if (isAloneByChance && earlier?.hasOpenIncident) {
    return { state: 'down', failuresInARow: failuresBefore + 1, failing: names, cause };
  }
  if (isAloneByChance || failing.length * 2 <= known.length) {
    return { state: 'partial', failuresInARow: 0, failing: names, cause };
  }
  const failuresInARow = failuresBefore + 1;
  if (failuresInARow >= failuresBeforeAlert) return { state: 'down', failuresInARow, failing: names, cause };
  // As before, until the next look confirms it.
  return { state: earlier?.state ?? 'unknown', failuresInARow, failing: names, cause };
}

function findMostCommon(texts: string[]): string | null {
  const counts = new Map<string, number>();
  texts.forEach((text) => counts.set(text, (counts.get(text) ?? 0) + 1));
  return [...counts].sort(([, first], [, second]) => second - first)[0]?.[0] ?? null;
}

/** Whether another look should come soon, because most places failed and that is not confirmed yet. */
export const isConfirming = ({ state, failuresInARow }: Pick<EarlierState, 'state' | 'failuresInARow'>) =>
  state !== 'down' && failuresInARow > 0;

/** The name has only the other address family, which is normal, so there is nothing to say about this one. */
export const isOtherFamilyOnly = (results: readonly PlaceResult[], family: AddressFamily) =>
  results.every((result) => result.family !== family || result.isExcluded) &&
  results.some((result) => result.family !== family && !result.isExcluded);
