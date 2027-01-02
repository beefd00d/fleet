import { eq } from 'drizzle-orm';
import type { CheckState } from '../../shared';
import type { Database } from '../../server/database/connection';
import { machine, service } from '../../server/database/schema';
import { dokployReadAccess } from '../../server/dokploy/dokployAccess';
import { isHostFor, normalizeHost } from '../../server/dokploy/hostNames';
import { readOwnAddresses } from '../../server/dokploy/ownAddresses';
import { findDokployExclusion, readRegistration } from '../../server/dokploy/registration';
import { connectToDokploy, DokployError } from '../../server/integrations/dokploy';
import type { AccessSettings } from '../../server/integrations/sealedAccess';

const askedAtOnce = 5;
/** Each one is a question of its own, and the owner waits for the answer. */
const mostServices = 300;
const limitMilliseconds = 60_000;

interface Question {
  name: string;
  machineId: string;
}

/** Whether Dokploy serves a name on a machine, asked now, because what Fleet saved can be an hour old. Never throws but for `signal`. */
export async function findDomainInDokploy(
  database: Database,
  settings: AccessSettings,
  { name, machineId }: Question,
  signal: AbortSignal,
): Promise<{ state: CheckState; text: string }> {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const machineName = target?.name ?? 'the machine';
  const unknown = (reason: string) => ({
    state: 'unchecked' as const,
    text: `Whether Dokploy has ${name} set up on ${machineName} is unknown: ${reason}. Check in Dokploy yourself`,
  });
  const exclusion = target?.isCentral ? null : findDokployExclusion(database, machineId);
  if (exclusion)
    return {
      state: 'unchecked',
      text: `Dokploy is not used on ${machineName}, so Fleet did not check there for ${name}`,
    };
  const access = dokployReadAccess.read(settings);
  if (access.state === 'missing') return unknown('it is not connected to Fleet');
  if (access.state === 'unreadable') return unknown('its API keys cannot be decrypted');

  const dokploy = connectToDokploy(access.access, AbortSignal.any([signal, AbortSignal.timeout(limitMilliseconds)]));
  try {
    const { servers, unreadable: unreadableServers } = await dokploy.listServers();
    const { own } = readOwnAddresses(database, machineId);
    const registered = readRegistration(database, machineId)?.serverId;
    // Null is Dokploy's own server.
    const serverIds: readonly (string | null)[] = target?.isCentral
      ? [null]
      : servers
          .filter(({ serverId, ipAddress }) => serverId === registered || own.has(ipAddress.toLowerCase()))
          .map(({ serverId }) => serverId);
    if (serverIds.length === 0) {
      if (unreadableServers > 0) return unknown('Fleet could not read every server in Dokploy');
      // Such as one that lost its SSH key there, which a read-only key does not see.
      if (registered) return unknown('the machine is registered in Dokploy, but the read-only key does not show it');
      return {
        state: 'warning',
        text: `Dokploy has no ${name} on ${machineName}, because that machine is not registered in Dokploy`,
      };
    }

    const { services, unreadable } = await dokploy.listServices();
    // Databases have no domains.
    const withDomains = services.filter(({ kind }) => kind === 'application' || kind === 'compose');
    const likely = new Set(
      database
        .select()
        .from(service)
        .where(eq(service.source, 'dokploy'))
        .all()
        .filter(({ domains }) => domains.some((host) => isHostFor(normalizeHost(host), normalizeHost(name))))
        .map(({ externalId }) => externalId),
    );
    const asked = withDomains
      .toSorted((first, second) => Number(likely.has(second.id)) - Number(likely.has(first.id)))
      .slice(0, mostServices);
    let isIncomplete = unreadable > 0 || asked.length < withDomains.length;
    const elsewhere = new Set<string>();
    const wanted = normalizeHost(name);
    /** For a wildcard: single names below it. The others would not work. */
    const below = new Set<string>();
    for (let start = 0; start < asked.length; start += askedAtOnce) {
      const places = await Promise.all(
        asked.slice(start, start + askedAtOnce).map(async (entry) => {
          try {
            return { entry, place: await dokploy.readPlace(entry) };
          } catch (error) {
            if (!(error instanceof DokployError) || !error.wasRefused) throw error;
            // One that was deleted meanwhile has no domain any more.
            if (!error.isGone) isIncomplete = true;
            return null;
          }
        }),
      );
      for (const found of places) {
        if (!found) continue;
        const { entry, place } = found;
        const hosts = place.domains.map(({ host }) => normalizeHost(host));
        if (serverIds.includes(place.serverId))
          hosts.filter((host) => isHostFor(wanted, host)).forEach((host) => below.add(host));
        if (!hosts.some((host) => isHostFor(host, wanted))) {
          isIncomplete ||= place.unreadable > 0;
          continue;
        }
        if (serverIds.includes(place.serverId)) {
          return { state: 'passed', text: `Dokploy has ${name} set up on ${machineName}, for ${entry.name}` };
        }
        elsewhere.add(
          servers.find(({ serverId }) => serverId === place.serverId)?.name ??
            (place.serverId === null ? 'its own machine' : 'another server'),
        );
      }
    }
    if (isIncomplete) return unknown('Fleet could not read every service in Dokploy');
    const present = [
      ...(elsewhere.size > 0 ? [`. It is on ${[...elsewhere].join(' and ')}`] : []),
      ...(below.size > 0 ? [`. It has only ${[...below].join(', ')}`] : []),
    ].join('');
    return { state: 'warning', text: `Dokploy has no ${name} set up on ${machineName}${present}` };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DokployError) return unknown(error.message);
    if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))
      return unknown('it took too long');
    throw error;
  }
}
