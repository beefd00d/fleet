import { z } from 'zod';
import {
  checkDefinitions,
  type CheckDifference,
  type CheckKey,
  type CheckSeverity,
  type CheckStatus,
} from '../../shared';
import type { checkResult, expectedState } from '../database/schema';
import { subjectOf, type Observation, type ObservedItem } from './observation';
import { isDerivedFromRules } from './judges/firewall';

const originSchema = z.enum(['fleet', 'fleet owner']);
const expectedItemSchema = z.object({
  id: z.string(),
  value: z.string(),
  origin: originSchema.optional(),
  /** Since when it is not there any more. */
  missingSince: z.iso.datetime().optional(),
});
export type ExpectedItem = z.infer<typeof expectedItemSchema>;
/** What is in `expected_state.expected`. For a rule that holds everywhere: the exceptions that the owner accepted. */
const expectedSchema = z.object({ items: z.array(expectedItemSchema) });

/** What is in `check_result.actual`. */
const actualSchema = z.object({
  items: z.array(z.object({ id: z.string(), value: z.string(), origin: originSchema.optional() })),
  /** Why something could not be read. */
  problem: z.string().nullable(),
  /** What nobody could look at. */
  notChecked: z.string().nullable(),
  isReviewed: z.boolean(),
});
export type Actual = z.infer<typeof actualSchema>;

export const readExpected = (row: Pick<typeof expectedState.$inferSelect, 'expected'> | undefined) =>
  expectedSchema.safeParse(row?.expected).data?.items ?? null;
export const readActual = (row: Pick<typeof checkResult.$inferSelect, 'actual'>): Actual =>
  actualSchema.safeParse(row.actual).data ?? {
    items: [],
    problem: 'What was found has a form that this version of Fleet does not know',
    notChecked: null,
    isReviewed: false,
  };

/** A service that restarts is gone for a moment. One that is gone for this long counts as new when it comes back. */
const longestAwayMilliseconds = 24 * 60 * 60 * 1000;
/** Here the thing itself must stay. In the other lists only something more is a finding. */
const isMissingFinding = (key: CheckKey, { id }: ExpectedItem) => key === 'firewall_rules' && !isDerivedFromRules(id);
const mayComeBack: readonly CheckKey[] = ['exposure_from_outside', 'exposure_programs', 'exposure_containers'];

const severityOrder: Readonly<Record<CheckSeverity, number>> = { critical: 0, warning: 1, notice: 2 };
export const compareSeverity = (first: CheckSeverity, second: CheckSeverity) =>
  severityOrder[first] - severityOrder[second];
export const worstOf = (differences: Pick<CheckDifference, 'severity'>[], other: CheckSeverity): CheckSeverity =>
  differences.map(({ severity }) => severity).sort(compareSeverity)[0] ?? other;

const isSame = (first: Pick<CheckDifference, 'id' | 'actual'>, second: Pick<CheckDifference, 'id' | 'actual'>) =>
  first.id === second.id && first.actual === second.actual;

export interface Comparison {
  differences: CheckDifference[];
  /** What is expected from now on, or null when nobody has said it yet. */
  expected: ExpectedItem[] | null;
  actual: Actual;
  /** Whether what was read shows something open. Otherwise it is only known from before. */
  hasSeenFinding: boolean;
}

/** Compares what is there with what is expected. `open` holds the findings of the last time. */
export function compare(
  key: CheckKey,
  { items, problem, notChecked }: Observation,
  { expected, open, now }: { expected: ExpectedItem[] | null; open: CheckDifference[]; now: Date },
): Comparison {
  const isList = checkDefinitions[key].appliesFrom === 'reviewed';
  // Nothing can hide in an empty list, so nobody has to look at it.
  const isReviewed = !isList || expected !== null || (items.length === 0 && problem === null);
  const actual: Actual = {
    items: items.map(({ id, value, origin }) => ({ id, value, ...(origin && { origin }) })),
    problem,
    notChecked,
    isReviewed,
  };
  if (!isReviewed) return { differences: [], expected: null, actual, hasSeenFinding: false };

  const known = expected ?? [];
  const isExpected = ({ id, value }: Pick<ObservedItem, 'id' | 'value'>) =>
    known.some((entry) => entry.id === id && entry.value === value);
  const isThere = ({ id }: { id: string }) => items.some((item) => item.id === id);
  const expectedValue = (id: string) => known.find((entry) => entry.id === id)?.value ?? null;

  const found: CheckDifference[] = items
    .filter((item) => !isExpected(item))
    .map(({ id, value, severity, meaning, expected: rule }) => ({
      id,
      severity,
      meaning,
      expected: isList ? expectedValue(id) : rule,
      actual: value,
      firstSeenAt: now.toISOString(),
    }));
  const missing: CheckDifference[] =
    problem === null
      ? known
          .filter((entry) => isMissingFinding(key, entry) && !isThere(entry))
          .map(({ id, value }) => ({
            id,
            severity: checkDefinitions[key].severity,
            meaning: 'It was there before. Somebody or a program took it away without Fleet.',
            expected: value,
            actual: null,
            firstSeenAt: now.toISOString(),
          }))
      : [];
  const seen = [...found, ...missing].map((difference) => {
    const before = open.find((entry) => isSame(entry, difference));
    return before ? { ...difference, firstSeenAt: before.firstSeenAt } : difference;
  });
  // What could not be read this time says nothing about what was open.
  const carried = problem === null ? [] : open.filter((entry) => !isThere(entry));
  return {
    differences: [...seen, ...carried].sort((first, second) => compareSeverity(first.severity, second.severity)),
    expected: problem === null ? forget(key, known, { isList, isThere, now }) : known,
    actual,
    hasSeenFinding: seen.length > 0,
  };
}

/** An accepted thing that went away is no longer expected, so that it is a finding when somebody brings it back. */
function forget(
  key: CheckKey,
  known: ExpectedItem[],
  { isList, isThere, now }: { isList: boolean; isThere: (entry: ExpectedItem) => boolean; now: Date },
): ExpectedItem[] {
  return known.flatMap(({ missingSince, ...entry }) => {
    if (isThere(entry)) return [entry];
    if (isList && isMissingFinding(key, entry)) return [entry];
    if (key === 'firewall_rules') return [entry];
    if (!mayComeBack.includes(key)) return [];
    const since = missingSince ?? now.toISOString();
    return now.getTime() - new Date(since).getTime() > longestAwayMilliseconds
      ? []
      : [{ ...entry, missingSince: since }];
  });
}

/** `ok` only when all of it was read and nothing is open. */
export function statusOf({ differences, actual, hasSeenFinding }: Omit<Comparison, 'expected'>): CheckStatus {
  if (hasSeenFinding) return 'changed';
  if (!actual.isReviewed || actual.problem !== null || actual.notChecked !== null) return 'unknown';
  return differences.length > 0 ? 'changed' : 'ok';
}

export interface OpenFinding extends CheckDifference {
  key: CheckKey;
}

/** On these the finding is that everybody reaches it, which is worse than what the machine says about the same port. */
const outsideChecks: readonly CheckKey[] = ['ssh_public_ports', 'exposure_from_outside'];

/** Without those about a port that the owner has been told is open to everybody. */
export const listNews = (opened: OpenFinding[], openBefore: OpenFinding[]) =>
  opened.filter(({ id, severity, key }) => {
    if (severity !== 'critical') return false;
    const subject = subjectOf(id);
    return (
      subject === null ||
      outsideChecks.includes(key) ||
      !openBefore.some((entry) => outsideChecks.includes(entry.key) && subjectOf(entry.id) === subject)
    );
  });

export const listOpened = (after: CheckDifference[], before: CheckDifference[]) =>
  after.filter((entry) => !before.some((present) => isSame(present, entry)));
