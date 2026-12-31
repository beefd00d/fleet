import { isIP } from 'node:net';
import { isWithin, readNetwork } from '../firewall/compareWaysIn';
import { isLettingIn } from '../firewall/rules';
import type { ExpectedItem } from './compare';
import { makeId, markOf, type Observation } from './observation';

interface Item {
  id: string;
  value: string;
}

const orderId = makeId('order');
export const isOrder = ({ id }: { id: string }) => id === orderId;
export const isRuleOfUfw = ({ value }: { value: string }) => /^IPv[46]: /.test(value);
export const isSame = (item: Item) => (other: Item) => item.id === other.id && item.value === other.value;

/** What `describeRule` wrote. */
const partsOfRule =
  /^(IPv[46]): (\S+) (\S+) (?:(tcp|udp) )?(?:on (\S+) )?(?:out on \S+ )?to \S+(?: port ([\d:,]+))? from (\S+)(?: |$)/;

const readRanges = (ports: string) =>
  ports.split(',').map((part) => {
    const [first = '', last = first] = part.split(':');
    return [Number(first), Number(last)] as const;
  });

const networkOf = (address: string) => (isIP(address.split('/')[0] ?? '') ? readNetwork(address) : null);

/** Whether one packet can fit both. What cannot be read counts as if it could. */
function canFitBoth(first: RegExpExecArray, second: RegExpExecArray): boolean {
  const areApart = <Value>(place: number, compare: (one: string, other: string) => Value) => {
    const [one, other] = [first[place], second[place]];
    return one !== undefined && other !== undefined && compare(one, other);
  };
  const isOtherProtocol = areApart(4, (one, other) => one !== other);
  const isOtherInterface = areApart(5, (one, other) => one !== other && !`${one}${other}`.includes('+'));
  const isOtherPort = areApart(6, (one, other) =>
    readRanges(one).every(([start, end]) => readRanges(other).every(([from, to]) => end < from || to < start)),
  );
  const isOtherSource = areApart(7, (one, other) => {
    const [network, another] = [networkOf(one), networkOf(other)];
    return network && another && !isWithin(network, another) && !isWithin(another, network);
  });
  return !(isOtherProtocol || isOtherInterface || isOtherPort || isOtherSource);
}

/** The place of a rule matters only beside another that a same packet can fit, and of which one lets it in and the other does not. */
function isOrdered(first: Item, second: Item): boolean {
  const [one, other] = [partsOfRule.exec(first.value), partsOfRule.exec(second.value)];
  if (!one || !other) return true;
  if (one[1] !== other[1] || one[3] !== other[3]) return false;
  return isLettingIn({ action: one[2] ?? '' }) !== isLettingIn({ action: other[2] ?? '' }) && canFitBoth(one, other);
}

const placesOf = (items: readonly Item[]) => new Map(items.map(({ value }, place) => [value, place]));

/** Pairs of rules that stand the other way round than expected. The first of each comes first now. */
export function findSwapped<Rule extends Item>(present: readonly Rule[], expected: readonly Item[]): [Rule, Rule][] {
  const places = placesOf(expected);
  const known = present.filter((item) => isRuleOfUfw(item) && expected.some(isSame(item)));
  const placeOf = ({ value }: Item) => places.get(value) ?? 0;
  return known.flatMap((first, index) =>
    known
      .slice(index + 1)
      .filter((second) => placeOf(second) < placeOf(first) && isOrdered(first, second))
      .map((second): [Rule, Rule] => [first, second]),
  );
}

const mostPairs = 3;

function describePairs(pairs: [Item, Item][]): string {
  const rest = pairs.slice(mostPairs);
  // Everything that is not shown is in the mark, so that nobody accepts it unseen.
  const more =
    rest.length > 0 ? `, and ${rest.length} more (${markOf(orderId, JSON.stringify(rest)).slice(0, 16)})` : '';
  const texts = pairs.slice(0, mostPairs).map(([first, second]) => `"${first.value}" before "${second.value}"`);
  return `Order of the rules: ${texts.join(', and ')}${more}`;
}

/**
 * Adds the finding about the order to what is there. The order of the expected rules is the one in which they are saved. A rule that is
 * a finding itself says nothing about the order of the others, which would then be a second finding about the same.
 */
export function judgeOrder(
  observation: Observation,
  saved: readonly ExpectedItem[] | null,
): { observation: Observation; expected: ExpectedItem[] | null } {
  if (!saved) return { observation, expected: null };
  const expected = saved.filter((entry) => !isOrder(entry));
  const swapped = findSwapped(observation.items, expected);
  if (swapped.length === 0) return { observation, expected };
  const item = {
    id: orderId,
    value: describePairs(swapped),
    expected: null,
    severity: 'critical' as const,
    meaning: 'The first rule that fits counts, so another order lets in others.',
  };
  const wanted = describePairs(swapped.map(([first, second]) => [second, first]));
  return {
    observation: { ...observation, items: [...observation.items, item] },
    expected: [...expected, { id: orderId, value: wanted }],
  };
}

/**
 * Puts more rules among those of which the order is known. Each stands to them as in `reference`, and nothing changes among the others: an
 * order that somebody else made is not taken over with a rule of Fleet, and ends as a finding when it is put right.
 */
export function placeRules<Rule extends Item>(
  known: readonly Rule[],
  added: readonly Rule[],
  reference: readonly Item[],
): Rule[] {
  const places = placesOf(reference);
  const placeOf = ({ value }: Item) => places.get(value) ?? reference.length;
  const placed = [...known];
  for (const rule of [...added].sort((first, second) => placeOf(first) - placeOf(second))) {
    const isRelevant = (other: Rule) => places.has(other.value) && isOrdered(rule, other);
    const last = placed.findLastIndex((other) => isRelevant(other) && placeOf(other) < placeOf(rule));
    const next = placed.findIndex((other) => isRelevant(other) && placeOf(other) > placeOf(rule));
    placed.splice(last >= 0 ? last + 1 : next >= 0 ? next : placed.length, 0, rule);
  }
  return placed;
}
