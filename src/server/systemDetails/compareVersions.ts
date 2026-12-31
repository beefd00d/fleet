import type { SystemSection } from '../../shared';
import { listFacts, type Fact } from './describeData';
import { itemId } from './itemId';
import { sectionParts, type ListPart } from './parts';
import type { SectionData } from './versions';

export interface FactChange {
  label: string;
  before: string | null;
  after: string | null;
}

export interface Difference {
  /** The same for the same thing in every comparison. */
  id: string;
  /** Such as `Packages`. Null for a single value, whose title is the name. */
  list: string | null;
  name: string;
  kind: 'added' | 'removed' | 'changed' | 'moved';
  /** Of what was added or removed. */
  facts: Fact[];
  /** Of what changed. */
  changes: FactChange[];
}

const unknownText = 'Not known';

/** What is different in the newer version. A part that one of them does not have was not read then, which is no change. */
export function compareVersions(section: SystemSection, older: SectionData, newer: SectionData): Difference[] {
  if (older === newer) return [];
  return Object.entries(sectionParts[section]).flatMap(([key, part]): Difference[] => {
    const [before, after] = [older[key], newer[key]];
    if (before === after || before === undefined || after === undefined) return [];
    if (part.kind === 'list') return compareLists(key, part, before as object[], after as object[]);
    const [old, now] = [part.text(before) ?? unknownText, part.text(after) ?? unknownText];
    if (old === now) return [];
    const changes = [{ label: '', before: old, after: now }];
    return [{ id: key, list: null, name: part.title, kind: 'changed', facts: [], changes }];
  });
}

/**
 * The first of some versions, oldest first, with what it did not say yet as it was when it was first said. An older fleet-audit gives
 * less, and without this a change after that would be missing when the two ends are compared.
 */
export function completeFirst(section: SystemSection, versions: SectionData[]): SectionData {
  const complete: SectionData = { ...versions[0] };
  for (const [key, part] of Object.entries(sectionParts[section])) {
    const known = versions.map((version) => version[key]).filter((value) => value !== undefined);
    if (known.length === 0) continue;
    complete[key] = part.kind === 'list' ? completeItems(part, known as object[][]) : known[0];
  }
  return complete;
}

function completeItems(part: ListPart, [first = [], ...later]: object[][]): object[] {
  const places = new Map(first.map((item, index) => [itemId(part, item), index]));
  const items = [...first];
  let before = new Set(first);
  for (const list of later) {
    for (const item of list) {
      // Most items of two versions are the same objects.
      if (before.has(item)) continue;
      const place = places.get(itemId(part, item));
      const old = place === undefined ? undefined : items[place];
      if (place !== undefined && old && Object.keys(item).some((key) => !(key in old)))
        items[place] = { ...item, ...old };
    }
    before = new Set(list);
  }
  return items;
}

function compareLists(key: string, part: ListPart, older: object[], newer: object[]): Difference[] {
  // Most items of two versions are the same objects.
  const [inOlder, inNewer] = [new Set(older), new Set(newer)];
  const withId = (item: object): [string, object] => [itemId(part, item), item];
  const gone = new Map(older.filter((item) => !inNewer.has(item)).map(withId));
  const come = new Map(newer.filter((item) => !inOlder.has(item)).map(withId));
  const describe = (id: string, item: object) => ({
    id: `${key} ${id}`,
    list: part.title,
    name: part.name(item),
    facts: [],
    changes: [],
  });
  const differences: Difference[] = [];
  for (const [id, item] of come) {
    const old = gone.get(id);
    if (!old) {
      differences.push({ ...describe(id, item), kind: 'added', facts: listFacts(part.facts(item)) });
      continue;
    }
    const [before, after] = [part.facts(old), part.facts(item)];
    const changes = Object.keys({ ...before, ...after }).flatMap((label) => {
      const [was, is] = [before[label] || null, after[label] || null];
      // What an older fleet-audit did not say is no change.
      if (before[label] === undefined || after[label] === undefined) return [];
      return was === is ? [] : [{ label, before: was, after: is }];
    });
    if (changes.length > 0) differences.push({ ...describe(id, item), kind: 'changed', changes });
  }
  for (const [id, item] of gone) {
    if (!come.has(id)) differences.push({ ...describe(id, item), kind: 'removed', facts: listFacts(part.facts(item)) });
  }
  const isMoved =
    part.isOrdered &&
    differences.length === 0 &&
    older.length === newer.length &&
    older.some((item, index) => itemId(part, item) !== itemId(part, newer[index] ?? {}));
  if (isMoved) {
    differences.push({
      id: `${key} order`,
      list: part.title,
      name: 'The order',
      kind: 'moved',
      facts: [],
      changes: [],
    });
  }
  return differences;
}
