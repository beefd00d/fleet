import { z } from 'zod';
import type { MachineSummary } from '../../server/machines/listMachines';
import { hostingKindLabels, machineKindLabels } from '../../shared';
import { statusLabels } from './StatusText';

interface FilterDefinition {
  key: string;
  label: string;
  valuesOf: (machine: MachineSummary) => string[];
}

const present = (value: string | null) => (value === null ? [] : [value]);

/** The filters of the dashboard. Each offers only what some machine has, in the words that the page shows. */
export const machineFilters = [
  { key: 'status', label: 'Status', valuesOf: ({ status }) => [statusLabels[status]] },
  { key: 'role', label: 'Role', valuesOf: ({ roles }) => roles.map(({ name }) => name) },
  { key: 'location', label: 'Location', valuesOf: ({ city }) => present(city) },
  { key: 'provider', label: 'Provider', valuesOf: ({ providerName }) => present(providerName) },
  { key: 'kind', label: 'Kind', valuesOf: ({ kind }) => [machineKindLabels[kind]] },
  { key: 'hosting', label: 'Hosting', valuesOf: ({ hosting }) => [hostingKindLabels[hosting]] },
  { key: 'tag', label: 'Tag', valuesOf: ({ tags }) => tags },
] as const satisfies FilterDefinition[];

export type FilterKey = (typeof machineFilters)[number]['key'];

const chosenValues = z.array(z.string()).optional().catch(undefined);

/** Kept in the address of the page, so that a filtered list can be a bookmark and survives going back. */
export const machineSearchSchema = z.object({
  text: z.string().optional().catch(undefined),
  status: chosenValues,
  role: chosenValues,
  location: chosenValues,
  provider: chosenValues,
  kind: chosenValues,
  hosting: chosenValues,
  tag: chosenValues,
});
export type MachineSearch = z.infer<typeof machineSearchSchema>;

export const listFilterOptions = (machines: MachineSummary[], { valuesOf }: FilterDefinition): string[] =>
  [...new Set(machines.flatMap(valuesOf))].sort((first, second) => first.localeCompare(second));

/** Every word of the search must be somewhere in the machine, and every filter in use must match. */
export function filterMachines(machines: MachineSummary[], search: MachineSearch): MachineSummary[] {
  const words = (search.text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  return machines.filter((machine) => {
    const searched = [machine.name, machine.identifier, machine.purpose, ...machine.alsoSearched]
      .filter((text) => text !== null)
      .join('\n')
      .toLowerCase();
    return (
      words.every((word) => searched.includes(word)) &&
      machineFilters.every(({ key, valuesOf }) => {
        const chosen = search[key];
        return !chosen?.length || valuesOf(machine).some((value) => chosen.includes(value));
      })
    );
  });
}
