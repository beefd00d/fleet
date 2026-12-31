import { createHash } from 'node:crypto';

/**
 * The data of a section, by the keys of `sectionParts`. A key that is missing was never read. `now` says what is special about the last
 * reading, by the same keys.
 */
export type SectionData = Record<string, unknown> & { now?: ReadingNotes };

export interface ReadingNotes {
  /** Could not be read, so the value is an older one. */
  unread?: Record<string, { reason: string; since: string }>;
  /** Only a part of it could be read. */
  partial?: Record<string, string[]>;
  /** The items, by `itemId`, that were not in such an incomplete answer, and may be gone. */
  kept?: Record<string, string[]>;
}

/** An item of a list that is taken from the newer version: where its run starts there, and how long it is. Or the item itself. */
type Step = [start: number, count: number] | { item: unknown };
/** How to make an older version out of the next one. True for a part that is the same. */
interface Difference {
  difference: Record<string, true | { steps: Step[] } | { value: unknown }>;
}

const isDifference = (data: object): data is Difference => 'difference' in data;

const leaveOutChanging = (key: string, value: unknown) => (key === 'space' || key === 'now' ? undefined : value);

export const hashSection = (data: SectionData): string =>
  createHash('sha256').update(JSON.stringify(data, leaveOutChanging)).digest('hex');

/** Without what changes all the time. */
export const stripChanging = (data: SectionData): SectionData =>
  JSON.parse(JSON.stringify(data, leaveOutChanging)) as SectionData;

function listSteps(older: unknown[], newer: unknown[]): Step[] {
  const places = new Map(newer.map((item, index) => [JSON.stringify(item), index]));
  const steps: Step[] = [];
  let expected = -1;
  for (const item of older) {
    const place = places.get(JSON.stringify(item));
    const last = steps.at(-1);
    if (place === undefined) steps.push({ item });
    else if (place === expected && Array.isArray(last)) last[1] += 1;
    else steps.push([place, 1]);
    expected = place === undefined ? -1 : place + 1;
  }
  return steps;
}

/**
 * What is stored for a version once there is a newer one: a list of a thousand packages of which one changed becomes a line. Whole when
 * that is shorter. Both must come from `stripChanging`.
 */
export function shortenVersion(older: SectionData, newer: SectionData): SectionData | Difference {
  const difference: Difference['difference'] = {};
  for (const [key, value] of Object.entries(older)) {
    const next = newer[key];
    if (JSON.stringify(value) === JSON.stringify(next)) difference[key] = true;
    else if (Array.isArray(value) && Array.isArray(next)) difference[key] = { steps: listSteps(value, next) };
    else difference[key] = { value };
  }
  const short = { difference };
  return JSON.stringify(short).length < JSON.stringify(older).length ? short : older;
}

/** The opposite of `shortenVersion`. Items that both have are the same objects, which makes comparing them fast. */
export function restoreVersion(stored: SectionData | Difference, newer: SectionData): SectionData {
  if (!isDifference(stored)) return stored;
  const restored: SectionData = {};
  for (const [key, part] of Object.entries(stored.difference)) {
    const next = newer[key];
    if (part === true) restored[key] = next;
    else if ('value' in part) restored[key] = part.value;
    else {
      const items = Array.isArray(next) ? (next as unknown[]) : [];
      restored[key] = part.steps.flatMap((step) =>
        Array.isArray(step) ? items.slice(step[0], step[0] + step[1]) : [step.item],
      );
    }
  }
  return restored;
}
