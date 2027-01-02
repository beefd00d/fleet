import { and, eq, inArray, ne, notInArray } from 'drizzle-orm';
import type { DiscoveredItemStatus, ExternalItem, JsonValue } from '../../shared';
import type { Reader, Transaction } from '../database/connection';
import { discoveredItem, integrationLink, machine, machineAddress, snapshot } from '../database/schema';
import { pulseKey } from '../integrations/pulse';
import { containersKey } from '../services/containerReadings';
import { planLinks, type KnownMachine, type Link } from './planLinks';

function listKnownMachines(database: Reader): KnownMachine[] {
  const addresses = database
    .select({ machineId: machineAddress.machineId, address: machineAddress.address })
    .from(machineAddress)
    .where(and(eq(machineAddress.scope, 'tailnet'), eq(machineAddress.status, 'active')))
    .all();
  return database
    .select({ id: machine.id, name: machine.name })
    .from(machine)
    .all()
    .map(({ id, name }) => ({
      id,
      name,
      tailnetAddresses: addresses.filter(({ machineId }) => machineId === id).map(({ address }) => address),
    }));
}

/**
 * Finds the machine of each item that an integration has listed, and keeps the others for the page Discovered. Never adds a machine and changes none.
 * `items` must be the whole list. Gives all links, also of items that are gone from the list.
 */
export function saveItems(
  transaction: Transaction,
  { integration, items, seenAt }: { integration: string; items: ExternalItem[]; seenAt: Date },
): Link[] {
  const discovered = transaction.select().from(discoveredItem).where(eq(discoveredItem.integration, integration)).all();
  const before = transaction.select().from(integrationLink).where(eq(integrationLink.integration, integration)).all();
  const ignored = new Set(discovered.filter(({ status }) => status === 'ignored').map(({ externalId }) => externalId));
  const links = planLinks({ machines: listKnownMachines(transaction), items, links: before, ignored });

  // First all that changed, because an item can go from one machine to another.
  const isKept = ({ externalId, machineId }: Link) =>
    links.some((link) => link.externalId === externalId && link.machineId === machineId);
  const dropped = before.filter((link) => !isKept(link));
  forgetLinks(transaction, integration, dropped);
  const listed = new Set(items.map(({ externalId }) => externalId));
  for (const { externalId, machineId, matchMethod } of links) {
    if (!listed.has(externalId)) continue;
    transaction
      .insert(integrationLink)
      .values({ integration, externalId, machineId, matchMethod, lastSeenAt: seenAt })
      .onConflictDoUpdate({
        target: [integrationLink.integration, integrationLink.externalId],
        set: { lastSeenAt: seenAt },
      })
      .run();
  }

  const linked = new Set(links.map(({ externalId }) => externalId));
  for (const item of items) {
    const { externalId } = item;
    const known = discovered.find((row) => row.externalId === externalId);
    const status: DiscoveredItemStatus = linked.has(externalId)
      ? 'linked'
      : known?.status === 'ignored'
        ? 'ignored'
        : 'new';
    // Every part of it is JSON.
    const values = { payload: item as unknown as JsonValue, status };
    transaction
      .insert(discoveredItem)
      .values({ integration, externalId, ...values })
      .onConflictDoUpdate({ target: [discoveredItem.integration, discoveredItem.externalId], set: values })
      .run();
  }
  // One that is ignored stays, in case it comes back, and one that is linked for its name in the list of links.
  transaction
    .delete(discoveredItem)
    .where(
      and(
        eq(discoveredItem.integration, integration),
        ne(discoveredItem.status, 'ignored'),
        notInArray(discoveredItem.externalId, [...listed, ...linked]),
      ),
    )
    .run();
  return links;
}

/** Also what the integration said, because that was about another item. */
export function forgetLinks(
  transaction: Pick<Transaction, 'delete'>,
  integration: string,
  links: Pick<Link, 'machineId'>[],
) {
  const machineIds = links.map(({ machineId }) => machineId);
  if (machineIds.length === 0) return;
  transaction
    .delete(integrationLink)
    .where(and(eq(integrationLink.integration, integration), inArray(integrationLink.machineId, machineIds)))
    .run();
  transaction
    .delete(snapshot)
    .where(
      and(
        inArray(snapshot.integration, integration === pulseKey ? [pulseKey, containersKey] : [integration]),
        inArray(snapshot.machineId, machineIds),
      ),
    )
    .run();
}
