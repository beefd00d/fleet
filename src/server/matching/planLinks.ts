import type { ExternalItem, LinkMatchMethod } from '../../shared';
import { normalizeAddress } from '../machines/addressScope';

export interface KnownMachine {
  id: string;
  name: string | null;
  /** Those that it has now. */
  tailnetAddresses: string[];
}
export interface Link {
  externalId: string;
  machineId: string;
  matchMethod: LinkMatchMethod;
}

interface Known {
  machines: KnownMachine[];
  items: ExternalItem[];
  /** The links from before. */
  links: Link[];
  /** The IDs of the items that the owner does not want to see. */
  ignored: ReadonlySet<string>;
}

/**
 * Which machine each item is, with at most one item for a machine. What is not in the answer is unknown and waits for the owner: a name
 * or an address that fits more than one is no answer.
 *
 * The address comes before the name, other than in the spec. Tailscale gives an address to one device only, while the old device of a machine
 * that was installed again keeps its name, and the new one is called `atlas-1`.
 */
export function planLinks({ machines, items, links, ignored }: Known): Link[] {
  const plan = new Map<string, Link>();
  const taken = new Set<string>();
  const add = (link: Link) => {
    if (plan.has(link.externalId) || taken.has(link.machineId)) return;
    plan.set(link.externalId, link);
    taken.add(link.machineId);
  };
  const listed = new Set(items.map(({ externalId }) => externalId));
  const earlier = links.filter(({ matchMethod }) => matchMethod === 'auto');
  const wasLinked = new Set(earlier.map(({ externalId }) => externalId));

  links.filter(({ matchMethod }) => matchMethod === 'manual').forEach(add);

  const ownersOf = (address: string) =>
    machines.filter(({ tailnetAddresses }) => tailnetAddresses.includes(normalizeAddress(address)));
  [...items]
    // The one that was linked before wins when two have an address of the same machine.
    .sort((first, second) => Number(wasLinked.has(second.externalId)) - Number(wasLinked.has(first.externalId)))
    .forEach(({ externalId, addresses }) => {
      const [owner, ...others] = new Set(addresses.flatMap(ownersOf));
      if (owner && others.length === 0) add({ externalId, machineId: owner.id, matchMethod: 'auto' });
    });

  // The machine or the device can have been renamed since.
  earlier.filter(({ externalId }) => listed.has(externalId)).forEach(add);

  const unknown = items.filter(
    ({ externalId, hasForeignName }) => !hasForeignName && !plan.has(externalId) && !ignored.has(externalId),
  );
  for (const { externalId, name } of unknown) {
    const isNamed = (other: { name: string | null }) => other.name?.toLowerCase() === name.toLowerCase();
    const owner = machines.find(isNamed);
    if (owner && unknown.filter(isNamed).length === 1) add({ externalId, machineId: owner.id, matchMethod: 'auto' });
  }

  // Last, so that a new device can take the place of one that is gone.
  earlier.forEach(add);
  return [...plan.values()];
}
