import { z } from 'zod';
import {
  checkDefinitions,
  outsideCheckKeys,
  type CheckDifference,
  type CheckKey,
  type CheckSeverity,
  type CheckStatus,
} from '../../shared';
import type { checkResult, expectedState } from '../database/schema';
import { mostItems, subjectOf, type Observation, type ObservedItem } from './observation';

const originSchema = z.enum(['fleet', 'fleet owner']);
const expectedItemSchema = z.object({
  id: z.string(),
  value: z.string(),
  /** As in `CheckDifference`. */
  state: z.string().optional(),
  origin: originSchema.optional(),
  /** Since when it is not there any more. */
  missingSince: z.iso.datetime().optional(),
  answeredAt: z.array(z.string()).optional(),
});
export type ExpectedItem = z.infer<typeof expectedItemSchema>;
/** What is in `expected_state.expected`. For a rule that holds everywhere: the exceptions that the owner accepted. */
const expectedSchema = z.object({ items: z.array(expectedItemSchema) });

/** What is in `check_result.actual`. */
const actualSchema = z.object({
  items: z.array(expectedItemSchema.omit({ missingSince: true })),
  /** Why something could not be read. */
  problem: z.string().nullable(),
  /** What nobody could look at. */
  notChecked: z.string().nullable(),
  isReviewed: z.boolean(),
  /** What the check is about is gone, and only what was open before is left. */
  isNotThere: z.boolean().optional(),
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
const isMissingFinding = (key: CheckKey) => key === 'firewall_rules';
const mayComeBack: readonly CheckKey[] = [
  'exposure_from_outside',
  'exposure_programs',
  'exposure_containers',
  'exposure_home_ports',
];

const severityOrder: Readonly<Record<CheckSeverity, number>> = { critical: 0, warning: 1, notice: 2 };
export const compareSeverity = (first: CheckSeverity, second: CheckSeverity) =>
  severityOrder[first] - severityOrder[second];
export const worstOf = (differences: Pick<CheckDifference, 'severity'>[], other: CheckSeverity): CheckSeverity =>
  differences.map(({ severity }) => severity).sort(compareSeverity)[0] ?? other;

type Comparable = Pick<CheckDifference, 'id' | 'actual' | 'state'>;
/** Where both have a state, only that counts. */
const isSame = (first: Comparable, second: Comparable) =>
  first.id === second.id &&
  (first.state !== undefined && second.state !== undefined
    ? first.state === second.state
    : first.actual === second.actual);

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
  { items, problem, notChecked, isBlind = false, isNotThere = false, cannotTell = () => false }: Observation,
  { expected, open, now }: { expected: ExpectedItem[] | null; open: CheckDifference[]; now: Date },
): Comparison {
  const isList = checkDefinitions[key].appliesFrom === 'reviewed';
  // Nothing can hide in an empty list, so nobody has to look at it.
  const isReviewed = !isList || expected !== null || (items.length === 0 && problem === null && !isBlind);
  const actual: Actual = {
    items: items.map(toExpected),
    problem,
    notChecked,
    isReviewed,
    ...(isNotThere && { isNotThere }),
  };
  if (!isReviewed) return { differences: [], expected: null, actual, hasSeenFinding: false };

  const known = expected ?? [];
  const isExpected = ({ id, value, state }: Pick<ObservedItem, 'id' | 'value' | 'state'>) =>
    known.some((entry) => isSame({ ...entry, actual: entry.value }, { id, actual: value, state }));
  const isThere = ({ id }: { id: string }) => items.some((item) => item.id === id);
  const expectedValue = (id: string) => known.find((entry) => entry.id === id)?.value ?? null;

  const found: CheckDifference[] = items
    .filter((item) => !isExpected(item))
    .map(({ id, value, state, severity, meaning, answeredAt, expected: rule }) => ({
      id,
      severity,
      meaning,
      expected: isList ? expectedValue(id) : rule,
      actual: value,
      firstSeenAt: now.toISOString(),
      ...(state && { state }),
      ...(answeredAt && { answeredAt }),
    }));
  const missing: CheckDifference[] =
    problem === null
      ? known
          .filter((entry) => isMissingFinding(key) && !isThere(entry) && !cannotTell(entry))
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
  const isGone = (entry: { id: string; value: string; answeredAt?: string[] | undefined }) =>
    problem === null && !isThere(entry) && !cannotTell(entry);
  const carried = open.filter(
    (entry) =>
      entry.id !== moreId &&
      !seen.some(({ id }) => id === entry.id) &&
      !isThere(entry) &&
      !isGone({ ...entry, value: entry.actual ?? entry.expected ?? '' }) &&
      // Accepted meanwhile.
      !(entry.actual !== null && isExpected({ id: entry.id, value: entry.actual, state: entry.state })),
  );
  return {
    differences: limitDifferences([...carried, ...seen], now).sort((first, second) =>
      compareSeverity(first.severity, second.severity),
    ),
    expected: forget(key, known, { isGone, isThere, now }),
    actual,
    hasSeenFinding: seen.length > 0,
  };
}

const moreId = 'more';

/** Without this, a machine that never gives a whole answer could add new findings for ever. */
function limitDifferences(differences: CheckDifference[], now: Date): CheckDifference[] {
  const [first] = differences;
  if (!first || differences.length <= mostItems) return differences;
  return [
    ...differences.slice(0, mostItems),
    {
      id: moreId,
      severity: 'critical',
      expected: null,
      // Without the number, which would make it a new finding at each check.
      actual: 'More than fit here',
      firstSeenAt: now.toISOString(),
      meaning: 'There are far more than on any usual machine. Look at the machine itself.',
    },
  ];
}

export const toExpected = ({
  id,
  value,
  state,
  origin,
  answeredAt,
}: Pick<ObservedItem, 'id' | 'value' | 'state' | 'origin' | 'answeredAt'> | ExpectedItem): ExpectedItem => ({
  id,
  value,
  ...(state && { state }),
  ...(origin && { origin }),
  ...(answeredAt && { answeredAt }),
});

/** An accepted thing that went away is no longer expected, so that it is a finding when somebody brings it back. */
function forget(
  key: CheckKey,
  known: ExpectedItem[],
  {
    isGone,
    isThere,
    now,
  }: { isGone: (entry: ExpectedItem) => boolean; isThere: (entry: ExpectedItem) => boolean; now: Date },
): ExpectedItem[] {
  return known.flatMap(({ missingSince, ...entry }) => {
    if (isThere(entry) || key === 'firewall_rules') return [entry];
    if (!isGone(entry)) return [{ ...entry, ...(missingSince && { missingSince }) }];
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
  if (!actual.isReviewed || actual.problem !== null) return 'unknown';
  // Still open, although nobody could look at it again. The dashboard goes by the status.
  if (differences.length > 0) return 'changed';
  return actual.notChecked === null ? 'ok' : 'unknown';
}

export interface OpenFinding extends CheckDifference {
  key: CheckKey;
}

/** On these the finding is that everybody reaches it, which is worse than what the machine says about the same port. */
const outsideChecks: readonly CheckKey[] = outsideCheckKeys;

/**
 * Without what only follows from something that the owner has been told: about a port, that it is open to everybody, and while the firewall
 * is off, that programs which were there already answer. SSH and a new program are always news.
 */
export const listNews = (opened: OpenFinding[], openBefore: OpenFinding[]) =>
  opened.filter(({ id, severity, key }) => {
    if (severity !== 'critical') return false;
    if (key === 'exposure_from_outside') return !openBefore.some((entry) => entry.key === 'firewall_on');
    if (key === 'ssh_public_ports') return true;
    const subject = subjectOf(id);
    return (
      subject === null ||
      !openBefore.some((entry) => outsideChecks.includes(entry.key) && subjectOf(entry.id) === subject)
    );
  });

export const listOpened = (after: CheckDifference[], before: CheckDifference[]) =>
  after.filter((entry) => !before.some((present) => isSame(present, entry)));
