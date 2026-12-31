import type { SystemSection } from '../../shared';
import { itemId } from './itemId';
import { sectionParts, type Facts } from './parts';
import type { SectionData } from './versions';

export interface Fact {
  label: string;
  text: string;
}

export interface DetailRow {
  id: string;
  name: string;
  facts: Fact[];
  /** Was not in the last answer, which was incomplete. */
  isKept: boolean;
}

export interface DetailGroup {
  key: string;
  title: string;
  rows: DetailRow[];
}

export interface DescribedSection {
  values: { key: string; title: string; text: string }[];
  lists: DetailGroup[];
}

const unknownText = 'Not known';

export const listFacts = (facts: Facts): Fact[] =>
  Object.entries(facts).flatMap(([label, text]) => (text ? [{ label, text }] : []));

/** A section as the owner reads it. A part that was never read is left out. */
export function describeData(section: SystemSection, data: SectionData): DescribedSection {
  const described: DescribedSection = { values: [], lists: [] };
  for (const [key, part] of Object.entries(sectionParts[section])) {
    const stored = data[key];
    if (stored === undefined) continue;
    if (part.kind === 'value') {
      described.values.push({ key, title: part.title, text: part.text(stored) ?? unknownText });
      continue;
    }
    const kept = new Set(data.now?.kept?.[key]);
    described.lists.push({
      key,
      title: part.title,
      rows: (stored as object[]).map((item) => {
        const id = itemId(part, item);
        return {
          id,
          name: part.name(item),
          facts: listFacts({ ...part.facts(item), ...part.current?.(item) }),
          isKept: kept.has(id),
        };
      }),
    });
  }
  return described;
}
