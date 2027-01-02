import { and, asc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  fleetTaskKeys,
  monitoringServices,
  taskDefinitions,
  type ChangeResult,
  type ExternalItem,
  type MonitoringService,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { discoveredItem, integrationLink, machine } from '../database/schema';
import { recordEvent } from '../events/events';
import { formatMoment } from '../formatMoment';
import { requestTask } from '../schedules/schedules';
import { dokployKey } from '../services/saveDokployServices';
import { forgetLinks } from './saveItems';

const itemSchema: z.ZodType<ExternalItem> = z.object({
  externalId: z.string(),
  name: z.string(),
  addresses: z.array(z.string()),
  hasForeignName: z.boolean().optional(),
  details: z.record(z.string(), z.json()),
});
const momentSchema = z.iso.datetime();

const isService = (key: string): key is MonitoringService => key in monitoringServices;
const labelOf = (integration: string) =>
  isService(integration) ? monitoringServices[integration] : integration === dokployKey ? 'Dokploy' : integration;

/** The name without what Tailscale adds while an older device still has it. */
const withoutNumber = (name: string) => name.replace(/-\d+$/, '');

function describeDetail(value: ExternalItem['details'][string]): string | null {
  if (value === null || typeof value === 'object') return null;
  return momentSchema.safeParse(value).success ? formatMoment(new Date(String(value))) : String(value);
}

type Row = typeof discoveredItem.$inferSelect;
interface NamedMachine {
  id: string;
  name: string | null;
}

function describeItem(
  { id, integration, payload }: Row,
  machines: NamedMachine[],
  isLinked: (machineId: string) => boolean,
) {
  const item = itemSchema.safeParse(payload).data;
  if (!item) return [];
  const name = item.name.toLowerCase();
  const findNamed = (wanted: string) => machines.find((one) => one.name === wanted);
  const same = findNamed(name);
  const earlier = same ? undefined : findNamed(withoutNumber(name));
  const service = labelOf(integration);
  const hint = same
    ? item.hasForeignName
      ? `It has the name of ${same.name}, but someone else gave it that name`
      : isLinked(same.id)
        ? `It has the name of ${same.name}, which is linked to another device. After a reinstallation, this can be the old device, which you can then remove in ${service}`
        : `It has the name of ${same.name}. Fleet links the two the next time it reads the devices, unless another device has this name too`
    : earlier
      ? `It may be ${earlier.name} after a reinstallation: ${service} adds a number while an older device still has the name`
      : null;
  return [
    {
      id,
      service,
      name: item.name,
      addresses: item.addresses,
      details: Object.entries(item.details).flatMap(([label, value]) => {
        const text = describeDetail(value);
        return text ? [{ label, text }] : [];
      }),
      hint,
      suggestedMachineId: item.hasForeignName ? null : ((same ?? earlier)?.id ?? null),
    },
  ];
}

/** What the outside services know and Fleet does not, and what the owner decided about it. */
export function readDiscovered(database: Reader) {
  const machines = database
    .select({ id: machine.id, name: machine.name, identifier: machine.identifier })
    .from(machine)
    .orderBy(asc(machine.name))
    .all();
  const rows = database.select().from(discoveredItem).orderBy(asc(discoveredItem.createdAt)).all();
  const links = database
    .select({ link: integrationLink, machineName: machine.name })
    .from(integrationLink)
    .innerJoin(machine, eq(integrationLink.machineId, machine.id))
    .orderBy(asc(machine.name))
    .all();
  const withStatus = (status: Row['status']) =>
    rows
      .filter((row) => row.status === status)
      .flatMap((row) =>
        describeItem(row, machines, (machineId) =>
          links.some(({ link }) => link.machineId === machineId && link.integration === row.integration),
        ),
      );
  const nameOf = (integration: string, externalId: string) => {
    const row = rows.find((one) => one.integration === integration && one.externalId === externalId);
    return itemSchema.safeParse(row?.payload).data?.name ?? externalId;
  };
  return {
    found: withStatus('new'),
    ignored: withStatus('ignored'),
    links: links.map(({ link: { id, integration, externalId, machineId, matchMethod }, machineName }) => ({
      id,
      machineId,
      isByOwner: matchMethod === 'manual',
      machineName,
      service: labelOf(integration),
      name: nameOf(integration, externalId),
    })),
    machines: machines.flatMap(({ id, name, identifier }) => (name === null ? [] : [{ id, name, identifier }])),
  };
}
export type Discovered = ReturnType<typeof readDiscovered>;
export type DiscoveredDevice = Discovered['found'][number];

const goneProblem = { ok: false, problem: 'This is no longer on the list. Reload the page' } as const;

/** Asks the service again, so that a change shows its result at once and not after the next poll. */
function readAgain(transaction: Transaction, integration: string, actor: string) {
  const taskKey = fleetTaskKeys.find((key) => taskDefinitions[key].integration === integration);
  if (taskKey) requestTask(transaction, { taskKey, machineId: null, actor });
}

const setStatus = (
  transaction: Transaction,
  { integration, externalId }: { integration: string; externalId: string },
  status: Row['status'],
) =>
  transaction
    .update(discoveredItem)
    .set({ status })
    .where(and(eq(discoveredItem.integration, integration), eq(discoveredItem.externalId, externalId)))
    .run();

/** The owner says which machine it is. That replaces what was linked to the machine before. */
export const linkItem = (
  database: Database,
  { itemId, machineId }: { itemId: string; machineId: string },
  actor: string,
): ChangeResult =>
  database.transaction(
    (transaction): ChangeResult => {
      const item = transaction.select().from(discoveredItem).where(eq(discoveredItem.id, itemId)).get();
      const target = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
      if (!item) return goneProblem;
      const isSameItem = and(
        eq(integrationLink.integration, item.integration),
        eq(integrationLink.externalId, item.externalId),
      );
      const existing = transaction.select().from(integrationLink).where(isSameItem).get();
      if (existing && existing.machineId === machineId) {
        // The poll was faster than the owner.
        transaction.update(integrationLink).set({ matchMethod: 'manual' }).where(isSameItem).run();
        return { ok: true };
      }
      if (existing) return goneProblem;
      if (!target) return { ok: false, problem: 'This machine no longer exists' };
      const { integration, externalId } = item;
      const replaced = transaction
        .select()
        .from(integrationLink)
        .where(and(eq(integrationLink.integration, integration), eq(integrationLink.machineId, machineId)))
        .get();
      if (replaced) setStatus(transaction, replaced, 'new');
      forgetLinks(transaction, integration, [{ machineId }]);
      transaction.insert(integrationLink).values({ integration, externalId, machineId, matchMethod: 'manual' }).run();
      transaction.update(discoveredItem).set({ status: 'linked' }).where(eq(discoveredItem.id, itemId)).run();
      const name = itemSchema.safeParse(item.payload).data?.name ?? externalId;
      recordEvent(transaction, {
        machineId,
        type: 'integration_changed',
        message: `Linked to ${name} of ${labelOf(integration)}`,
        actor,
      });
      readAgain(transaction, integration, actor);
      return { ok: true };
    },
    { behavior: 'immediate' },
  );

/**
 * After a link that the owner made, Fleet looks for the device of the machine by itself again. One that Fleet made was wrong, so the device
 * is then ignored: otherwise the next reading would link it by its name again.
 */
export const unlinkItem = (database: Database, linkId: string, actor: string): ChangeResult =>
  database.transaction(
    (transaction): ChangeResult => {
      const link = transaction.select().from(integrationLink).where(eq(integrationLink.id, linkId)).get();
      if (!link) return goneProblem;
      const { integration, machineId } = link;
      forgetLinks(transaction, integration, [link]);
      setStatus(transaction, link, link.matchMethod === 'manual' ? 'new' : 'ignored');
      recordEvent(transaction, {
        machineId,
        type: 'integration_changed',
        message: `Removed the link to ${labelOf(integration)}`,
        actor,
      });
      readAgain(transaction, integration, actor);
      return { ok: true };
    },
    { behavior: 'immediate' },
  );

/** Hides something that is no machine of the owner's list, such as a phone, or shows it again. */
export const setIgnored = (database: Database, itemId: string, isIgnored: boolean, actor: string): ChangeResult =>
  database.transaction(
    (transaction): ChangeResult => {
      const [item] = transaction
        .update(discoveredItem)
        .set({ status: isIgnored ? 'ignored' : 'new' })
        .where(and(eq(discoveredItem.id, itemId), inArray(discoveredItem.status, ['new', 'ignored'])))
        .returning()
        .all();
      if (!item) return goneProblem;
      // It can be a machine that Fleet finds by its name.
      if (!isIgnored) readAgain(transaction, item.integration, actor);
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
