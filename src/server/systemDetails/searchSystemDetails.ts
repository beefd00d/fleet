import { and, eq, ne, sql } from 'drizzle-orm';
import { systemSectionTitles, type SystemSection } from '../../shared';
import type { Reader } from '../database/connection';
import { machine, systemDetails } from '../database/schema';
import { listFacts, type Fact } from './describeData';
import { sectionParts } from './parts';
import type { SectionData } from './versions';

const mostFindings = 100;

export interface Finding {
  section: SystemSection;
  sectionTitle: string;
  /** Null for a single value. */
  list: string | null;
  name: string;
  facts: Fact[];
  machines: { id: string; name: string }[];
}

/**
 * Looks for every word of the text in the present system details of all machines. `openssl 3.0.13` finds the packages with both in their
 * name, version or source. The same finding on several machines is one.
 */
export function searchSystemDetails(database: Reader, text: string): { findings: Finding[]; total: number } {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  const rows = database
    .select({
      machineId: machine.id,
      machineName: machine.name,
      section: systemDetails.section,
      data: systemDetails.data,
    })
    .from(systemDetails)
    .innerJoin(machine, eq(machine.id, systemDetails.machineId))
    .where(
      and(
        ne(machine.lifecycle, 'retired'),
        sql`${systemDetails.firstSeenAt} = (select max(newest.first_seen_at) from system_details as newest
          where newest.machine_id = ${systemDetails.machineId} and newest.section = ${systemDetails.section})`,
      ),
    )
    .orderBy(machine.name)
    .all();
  const found = new Map<string, Finding>();
  for (const { machineId, machineName, section, data } of rows) {
    const owner = { id: machineId, name: machineName ?? 'A machine without a name' };
    const add = (list: string | null, name: string, facts: Fact[]) => {
      const searched = [name, ...facts.map(({ text: fact }) => fact)].join('\n').toLowerCase();
      if (!words.every((word) => searched.includes(word))) return;
      const key = JSON.stringify([section, list, name, facts]);
      const known = found.get(key);
      if (known) {
        if (known.machines.at(-1)?.id !== machineId) known.machines.push(owner);
        return;
      }
      const sectionTitle = systemSectionTitles[section];
      found.set(key, { section, sectionTitle, list, name, facts, machines: [owner] });
    };
    for (const [key, part] of Object.entries(sectionParts[section])) {
      const stored = (data as SectionData)[key];
      if (stored === undefined) continue;
      if (part.kind === 'value') {
        const value = part.text(stored);
        if (value) add(null, part.title, [{ label: '', text: value }]);
      } else for (const item of stored as object[]) add(part.title, part.name(item), listFacts(part.facts(item)));
    }
  }
  const findings = [...found.values()]
    .map((finding) => ({ finding, rank: rankName(finding.name, words) }))
    .toSorted(
      (first, second) => first.rank - second.rank || second.finding.machines.length - first.finding.machines.length,
    )
    .slice(0, mostFindings)
    .map(({ finding }) => finding);
  return { findings, total: found.size };
}

/** What has the name that was typed comes first, and then what begins with it. */
function rankName(name: string, words: string[]) {
  const lower = name.toLowerCase();
  if (words.includes(lower)) return 0;
  return words.some((word) => lower.startsWith(word)) ? 1 : 2;
}
