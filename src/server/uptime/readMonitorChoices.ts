import { and, asc, eq, inArray } from 'drizzle-orm';
import {
  fleetSshPort,
  readAuditCheck,
  type AuditValue,
  type MonitorChoices,
  type MonitorSuggestion,
  type PlaceChoice,
} from '../../shared';
import { listPortsThatAnswered } from '../checks/portsThatAnswered';
import type { Reader } from '../database/connection';
import { dnsRecord, domain, location, machine, machineAddress, monitor } from '../database/schema';
import { readSavedAudit } from '../detection/savedAudit';
import { isWildcardHost, normalizeHost } from '../dokploy/hostNames';
import { listDokployServices } from '../services/saveDokployServices';
import { machineNamePurpose } from '../dns/machineNames';
import { wholeName } from '../dns/planRecords';
import { listCheckedMachines } from '../machines/checkedMachines';
import { listMachinesWithLogin } from '../ssh/access';

/** The spec says that two or three places are enough, and the central machine is one of them. */
const suggestedPlaces = 2;
const webPorts: readonly number[] = [80, 443];
const defaultNames: Readonly<Record<number, string>> = { 22: 'SSH', [fleetSshPort]: 'SSH' };
const wildcard = '*';
const tailscaleProgram = 'tailscaled';

/** What the form offers. Nothing of it is added without the owner. */
export function readMonitorChoices(database: Reader, adminUser: string | undefined): MonitorChoices {
  const central = database.select({ name: machine.name }).from(machine).where(eq(machine.isCentral, true)).get();
  return {
    centralName: central ? (central.name ?? 'The Fleet host') : null,
    places: listPlaces(database, adminUser),
    machines: database
      .select({ id: machine.id, name: machine.name })
      .from(machine)
      .where(eq(machine.lifecycle, 'active'))
      .orderBy(asc(machine.name))
      .all()
      .map(({ id, name }) => ({ id, name: name ?? 'A machine without a name' })),
    suggestions: listSuggestions(database),
  };
}

/** Machines that Fleet can log in to by itself. Those at home come last and are never suggested. */
function listPlaces(database: Reader, adminUser: string | undefined): PlaceChoice[] {
  const withLogin = listMachinesWithLogin(database, adminUser);
  const ids = listCheckedMachines(database).map(({ id }) => id);
  const rows = database
    .select({ target: machine, place: location })
    .from(machine)
    .leftJoin(location, eq(machine.locationId, location.id))
    .where(inArray(machine.id, ids))
    .orderBy(asc(machine.name))
    .all();
  // Fleet knows no distances, so another country counts as far away, and then another city.
  const taken = rows.filter(({ target }) => target.isCentral).map(({ place }) => place);
  const suggested = new Set<string>();
  const usable = rows.filter(({ target }) => !target.isCentral && withLogin.has(target.id));
  const isNew = (field: 'country' | 'id') => (row: (typeof rows)[number]) =>
    row.target.hosting !== 'home' &&
    row.place !== null &&
    !suggested.has(row.target.id) &&
    taken.every((other) => other?.[field] !== row.place?.[field]);
  while (suggested.size < suggestedPlaces) {
    const next = usable.find(isNew('country')) ?? usable.find(isNew('id'));
    if (!next) break;
    suggested.add(next.target.id);
    taken.push(next.place);
  }
  return usable
    .map(({ target, place }) => ({
      id: target.id,
      name: target.name ?? 'A machine without a name',
      city: place?.city ?? null,
      isHome: target.hosting === 'home',
      isSuggested: suggested.has(target.id),
    }))
    .sort((first, second) => Number(first.isHome) - Number(second.isHome));
}

function listSuggestions(database: Reader): MonitorSuggestion[] {
  const existing = new Set(
    database
      .select({ target: monitor.target, port: monitor.port })
      .from(monitor)
      .all()
      .map(({ target, port }) => `${target} ${port ?? ''}`),
  );
  const inDns = listWebNames(database);
  const watchedHosts = new Set([...existing.keys(), ...inDns.map(({ target }) => target)].map(readHost));
  const names = [...inDns, ...listDokployNames(database).filter(({ target }) => !watchedHosts.has(readHost(target)))];
  const withWebsite = new Set(names.map(({ machineId }) => machineId));
  const ports = listOpenPorts(database).filter(
    ({ machineId, port }) => !withWebsite.has(machineId) || port === null || !webPorts.includes(port),
  );
  return [...names, ...ports].filter(({ target, port }) => !existing.has(`${target} ${port ?? ''}`));
}

/** Null for a target that is no website. */
const readHost = (target: string) =>
  /^https?:/.test(target) && URL.canParse(target) ? new URL(target).hostname : null;

/** The domains in Dokploy, also those whose records Fleet does not have. Of a name on two machines the first one. */
function listDokployNames(database: Reader): MonitorSuggestion[] {
  const names = new Map<string, MonitorSuggestion>();
  const machineNames = new Map(
    database
      .select({ id: machine.id, name: machine.name })
      .from(machine)
      .all()
      .map(({ id, name }) => [id, name]),
  );
  for (const { domains, machineId } of listDokployServices(database)) {
    for (const name of domains.map(normalizeHost)) {
      if (names.has(name) || isWildcardHost(name)) continue;
      names.set(name, {
        name,
        type: 'http',
        target: `https://${name}/`,
        port: null,
        reach: 'internet',
        machineId,
        machineName: machineNames.get(machineId) ?? 'A machine without a name',
      });
    }
  }
  return [...names.values()].sort((first, second) => first.name.localeCompare(second.name));
}

/** The names that were pointed at a machine. Not those that every machine has for itself. */
function listWebNames(database: Reader): MonitorSuggestion[] {
  const rows = database
    .select({ record: dnsRecord, domainName: domain.name, address: machineAddress, pointedAt: machine })
    .from(dnsRecord)
    .innerJoin(domain, and(eq(dnsRecord.domainId, domain.id), eq(domain.managed, true)))
    .innerJoin(machineAddress, and(eq(machineAddress.address, dnsRecord.content), eq(machineAddress.status, 'active')))
    .innerJoin(machine, eq(machineAddress.machineId, machine.id))
    .where(inArray(dnsRecord.type, ['A', 'AAAA']))
    .all();
  const names = new Map<string, MonitorSuggestion>();
  const machineNames = new Map(
    database
      .select({ id: machine.id, name: machine.name })
      .from(machine)
      .all()
      .map(({ id, name }) => [id, name]),
  );
  for (const { record, domainName, address, pointedAt } of rows) {
    const name = wholeName(domainName, record);
    const isUsable = ['public', 'tailnet'].includes(address.scope) && !name.includes(wildcard);
    if (!isUsable || record.purpose === machineNamePurpose || names.has(name)) continue;
    // Visitors can reach a service through another machine than the one that it runs on.
    const machineId = record.runsOnMachineId ?? pointedAt.id;
    names.set(name, {
      name,
      type: 'http',
      target: `https://${name}/`,
      port: null,
      reach: address.scope === 'tailnet' ? 'tailnet' : 'internet',
      machineId,
      machineName: machineNames.get(machineId) ?? 'A machine without a name',
    });
  }
  return [...names.values()].sort((first, second) => first.name.localeCompare(second.name));
}

/** Tailscale has ports of its own, which are others after each restart. Only what Tailscale Serve offers is worth a monitor. */
const isOwnPortOfTailscale = (
  { port, processes }: AuditValue<'exposure.listening'>[number],
  portsOfServe: readonly number[],
) => processes.some(({ program }) => program === tailscaleProgram) && !portsOfServe.includes(port);

/** What answered from outside at the last check, and what listens only on the tailnet address. */
function listOpenPorts(database: Reader): MonitorSuggestion[] {
  const addresses = database
    .select()
    .from(machineAddress)
    .where(
      and(eq(machineAddress.family, 'ipv4'), eq(machineAddress.isPrimary, true), eq(machineAddress.status, 'active')),
    )
    .all();
  return listCheckedMachines(database).flatMap(({ id, name }) => {
    const addressIn = (scope: string) => addresses.find((one) => one.machineId === id && one.scope === scope)?.address;
    const audit = readSavedAudit(database, id)?.audit;
    const check = audit && readAuditCheck(audit, 'exposure.listening');
    const listening = check && 'value' in check ? check.value : [];
    const serve = audit && readAuditCheck(audit, 'tailscale.serve');
    const portsOfServe = serve && 'value' in serve ? serve.value.ports : [];
    const onTailnet = listening.filter(
      (one) => one.protocol === 'tcp' && one.scope === 'tailnet' && !isOwnPortOfTailscale(one, portsOfServe),
    );
    const describe = (port: number, reach: MonitorSuggestion['reach'], target: string): MonitorSuggestion => ({
      name: `${name ?? 'Machine'} ${defaultNames[port] ?? `port ${port}`}`,
      type: 'tcp',
      target,
      port,
      reach,
      machineId: id,
      machineName: name ?? 'A machine without a name',
    });
    const publicAddress = addressIn('public');
    const tailnetAddress = addressIn('tailnet');
    return [
      ...(publicAddress
        ? listPortsThatAnswered(database, id).map((port) => describe(port, 'internet', publicAddress))
        : []),
      ...(tailnetAddress
        ? [...new Set(onTailnet.map(({ port }) => port))].map((port) => describe(port, 'tailnet', tailnetAddress))
        : []),
    ];
  });
}
