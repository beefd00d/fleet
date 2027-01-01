import { z } from 'zod';
import type { LiveState, ServiceType, ShownService } from '../../shared';
import { machineTitle } from '../machines/machineText';

export const typeLabels: Record<ServiceType, string> = {
  application: 'Application',
  compose: 'Compose',
  database: 'Database',
  container: 'Container',
};

export const stateLabels: Record<LiveState, string> = {
  running: 'Running',
  partly: 'Partly running',
  stopped: 'Stopped',
  unknown: 'Cannot tell',
};

/** TrueNAS keeps its apps itself, and calls them so. */
export const typeText = ({ type, keeper }: ShownService) => (keeper === 'truenas' ? 'TrueNAS app' : typeLabels[type]);

interface FilterDefinition {
  key: string;
  label: string;
  valueOf: (service: ShownService) => string | null;
}

/** Each offers only what some service has, in the words that the page shows. */
export const serviceFilters = [
  { key: 'machine', label: 'Machine', valueOf: ({ machineName }) => machineTitle({ name: machineName }) },
  { key: 'project', label: 'Project', valueOf: ({ project }) => project },
  { key: 'type', label: 'Type', valueOf: typeText },
  { key: 'state', label: 'State', valueOf: ({ state }) => stateLabels[state] },
] as const satisfies FilterDefinition[];

const chosenValues = z.array(z.string()).optional().catch(undefined);

/** Kept in the address of the page, so that a filtered list can be a bookmark and survives going back. */
export const serviceSearchSchema = z.object({
  text: z.string().optional().catch(undefined),
  machine: chosenValues,
  project: chosenValues,
  type: chosenValues,
  state: chosenValues,
});
export type ServiceSearch = z.infer<typeof serviceSearchSchema>;

export const listServiceOptions = (services: ShownService[], { valueOf }: FilterDefinition): string[] =>
  [...new Set(services.map(valueOf).filter((value) => value !== null))].toSorted((first, second) =>
    first.localeCompare(second),
  );

/** Every word of the search must be somewhere in the service, and every filter in use must match. */
export function filterServices(services: ShownService[], search: ServiceSearch): ShownService[] {
  const words = (search.text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  return services.filter((service) => {
    const searched = [service.name, service.machineName, service.project, service.environment, ...service.domains]
      .filter((text) => text !== null)
      .join('\n')
      .toLowerCase();
    return (
      words.every((word) => searched.includes(word)) &&
      serviceFilters.every(({ key, valueOf }) => {
        const chosen = search[key];
        const value = valueOf(service);
        return !chosen?.length || (value !== null && chosen.includes(value));
      })
    );
  });
}
