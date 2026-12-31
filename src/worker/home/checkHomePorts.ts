import { and, eq, ne } from 'drizzle-orm';
import { z } from 'zod';
import type { Database, Reader, Transaction } from '../../server/database/connection';
import { machine, machineAddress } from '../../server/database/schema';
import { readSavedAudit } from '../../server/detection/savedAudit';
import { findRouteIntoHome, type Route } from '../../server/home/homeGateway';
import { homePortsKey, readHomePorts, saveHomeSnapshot } from '../../server/home/homeSnapshots';
import { describeAddress } from '../../server/machines/addressScope';
import { notify } from '../../server/notifications/notify';
import { fleetSshPort, readAuditCheck, type HomePortsSnapshot } from '../../shared';
import { probePort } from '../ssh';
import type { FleetTask } from '../tasks/task';
import { withGateway, type AskGateway, type GatewayRunning } from './gatewaySession';

/**
 * What routers forward and programs open by themselves, most often. Not every port: 65535 connections to an internet provider look like an
 * attack, the address can belong to somebody else a moment later, and a gateway that was broken into could name any address.
 */
const usualPorts = [
  21,
  22,
  23,
  25,
  53,
  80,
  81,
  88,
  110,
  111,
  135,
  139,
  143,
  389,
  443,
  444,
  445,
  465,
  500,
  515,
  548,
  554,
  587,
  631,
  636,
  873,
  993,
  995,
  1080,
  1194,
  1433,
  1521,
  1723,
  1880,
  1883,
  1900,
  2022,
  2049,
  2222,
  2375,
  2376,
  3000,
  3001,
  3128,
  3306,
  3389,
  4000,
  4433,
  4443,
  4567,
  5000,
  5001,
  5060,
  5201,
  5357,
  5432,
  5555,
  5601,
  5672,
  fleetSshPort,
  5900,
  5901,
  5984,
  5985,
  6379,
  6443,
  6881,
  7000,
  7547,
  7681,
  7878,
  8000,
  8006,
  8008,
  8080,
  8081,
  8083,
  8086,
  8088,
  8096,
  8123,
  8181,
  8200,
  8291,
  8443,
  8554,
  8686,
  8728,
  8787,
  8883,
  8888,
  8920,
  8989,
  9000,
  9001,
  9042,
  9080,
  9090,
  9091,
  9100,
  9200,
  9443,
  9999,
  10000,
  11211,
  15672,
  19999,
  25565,
  27017,
  32400,
  37777,
  49152,
  51413,
];
const mostPorts = 300;
const portsAtOnce = 20;
const mostLooks = 2;
const addressMilliseconds = 60_000;
/** Some providers answer for every port themselves, and that says nothing about the home. */
const mostBelievedShare = 0.5;

const addressCommand = 'tailscale netcheck --format=json-line 2> /dev/null';
const netcheckSchema = z.object({ GlobalV4: z.string() });

/** The public IPv4 address that the gateway sees itself come from, or null. It comes with a port behind it. */
export function parseHomeAddress(output: string): string | null {
  let answer: unknown;
  try {
    answer = JSON.parse(output.trim().split('\n').at(-1) ?? '');
  } catch {
    return null;
  }
  const [, address] = /^([\d.]+):\d+$/.exec(netcheckSchema.safeParse(answer).data?.GlobalV4 ?? '') ?? [];
  return address && z.ipv4().safeParse(address).success && describeAddress(address).scope === 'public' ? address : null;
}

type Address = { address: string } | { problem: string };

/** Asked each time and saved nowhere, because it can change and nobody needs to see it. No problem here has it in its text. */
async function readHomeAddress(database: Reader, ask: AskGateway, name: string): Promise<Address> {
  const answer = await ask({ command: addressCommand, timeoutMilliseconds: addressMilliseconds });
  if ('problem' in answer) return answer;
  const address = parseHomeAddress(answer.output);
  if (address === null) return { problem: `${name} could not find out the public address of the home` };
  const rented = database
    .select({ id: machine.id })
    .from(machineAddress)
    .innerJoin(machine, eq(machineAddress.machineId, machine.id))
    .where(and(eq(machineAddress.address, address), ne(machine.hosting, 'home')))
    .get();
  if (!rented) return { address };
  return {
    problem: `The internet traffic of ${name} goes out through another of your machines, so its home address is hidden`,
  };
}

/** The usual ones, those that were open before, and those on which a machine of this home listens. */
function choosePorts(database: Reader, { locationId }: HomeMachine, before: HomePortsSnapshot | null): number[] {
  const listening = database
    .select({ id: machine.id })
    .from(machine)
    .where(and(eq(machine.hosting, 'home'), locationId ? eq(machine.locationId, locationId) : undefined))
    .all()
    .flatMap(({ id }) => {
      const saved = readSavedAudit(database, id);
      const found = saved && readAuditCheck(saved.audit, 'exposure.listening');
      return found && 'value' in found
        ? found.value
            .filter(({ protocol, scope }) => protocol === 'tcp' && scope !== 'loopback')
            .map(({ port }) => port)
        : [];
    });
  const known = before?.openPorts.map(({ port }) => port) ?? [];
  return [...new Set([...known, ...usualPorts, ...listening])].slice(0, mostPorts);
}

async function findOpenPorts(address: string, ports: number[], signal: AbortSignal): Promise<number[]> {
  const waiting = [...ports];
  const open: number[] = [];
  const askNext = async () => {
    for (let port = waiting.shift(); port !== undefined; port = waiting.shift()) {
      if ((await probePort(address, port, signal)) === 'open') open.push(port);
    }
  };
  await Promise.all(Array.from({ length: portsAtOnce }, askNext));
  return open.sort((first, second) => first - second);
}

type Look = { openPorts: number[] } | { problem: string };

async function lookAtHome(
  database: Reader,
  ask: AskGateway,
  name: string,
  ports: number[],
  signal: AbortSignal,
): Promise<Look> {
  for (let look = 0; look < mostLooks; look += 1) {
    const before = await readHomeAddress(database, ask, name);
    if ('problem' in before) return before;
    const openPorts = await findOpenPorts(before.address, ports, signal);
    // The provider can have given the address to a stranger meanwhile, whose ports these would be.
    const after = await readHomeAddress(database, ask, name);
    if ('problem' in after) return after;
    if (after.address !== before.address) continue;
    if (openPorts.length > ports.length * mostBelievedShare) {
      return { problem: 'Nearly every port answers, so something at the internet provider answers for the home' };
    }
    return { openPorts };
  }
  return { problem: 'The public address of the home changed during the look, twice' };
}

type HomeMachine = typeof machine.$inferSelect;

function saveLook(
  transaction: Transaction,
  { id, name }: HomeMachine,
  { look, askedPorts, lookedAt }: { look: Look; askedPorts: number; lookedAt: Date },
) {
  const before = readHomePorts(transaction, id)?.data ?? null;
  const seenAt = lookedAt.toISOString();
  if ('problem' in look) {
    const kept = before ?? { openPorts: [], askedPorts: 0, checkedAt: null };
    const payload = { ...kept, problem: look.problem };
    saveHomeSnapshot(transaction, id, { integration: homePortsKey, payload }, lookedAt);
    return;
  }
  const openPorts = look.openPorts.map(
    (port) => before?.openPorts.find((known) => known.port === port) ?? { port, firstSeenAt: seenAt },
  );
  const payload = { openPorts, askedPorts, checkedAt: seenAt, problem: null };
  saveHomeSnapshot(transaction, id, { integration: homePortsKey, payload }, lookedAt);
  const added = openPorts.filter(({ firstSeenAt }) => firstSeenAt === seenAt).map(({ port }) => port);
  if (added.length === 0) return;
  notify(transaction, {
    dedupeKey: `home_ports ${id} ${seenAt}`,
    kind: 'finding',
    // The owner has reviewed nothing at the first look, and what they opened themselves is in it.
    severity: before?.checkedAt ? 'critical' : 'warning',
    machineId: id,
    // The daily summary shows only the title.
    title: `${describePorts(added)} open at the home of ${name ?? 'your gateway'}`,
    body: 'Fleet reached this from the internet. Look for a forwarded port or UPnP in the settings of the router.',
  });
}

const mostNamedPorts = 10;
function describePorts(ports: number[]): string {
  const named = ports.slice(0, mostNamedPorts).join(', ');
  const others = ports.length - mostNamedPorts;
  return `${ports.length === 1 ? 'Port' : 'Ports'} ${named}${others > 0 ? ` and ${others} more` : ''} ${ports.length === 1 ? 'is' : 'are'}`;
}

async function checkHome(
  database: Database,
  gatewayMachine: HomeMachine,
  running: GatewayRunning,
): Promise<string | null> {
  const route = findRouteIntoHome(database, gatewayMachine);
  const ports = choosePorts(database, gatewayMachine, readHomePorts(database, gatewayMachine.id)?.data ?? null);
  const look = await askHome(database, route, ports, running);
  database.transaction(
    (transaction) => {
      const current = transaction.select().from(machine).where(eq(machine.id, gatewayMachine.id)).get();
      // It can have moved to another home during the look.
      if (!current?.isHomeGateway || current.locationId !== gatewayMachine.locationId) return;
      saveLook(transaction, current, { look, askedPorts: ports.length, lookedAt: new Date() });
    },
    { behavior: 'immediate' },
  );
  // At its own home Fleet can never look from outside, which is no failure.
  return 'problem' in look && route.kind !== 'direct' ? look.problem : null;
}

function askHome(database: Reader, route: Route, ports: number[], running: GatewayRunning): Promise<Look> {
  if (route.kind === 'gateway') {
    const { gateway } = route;
    return withGateway(gateway, running, (ask) => lookAtHome(database, ask, gateway.name, ports, running.signal));
  }
  const problem =
    route.kind === 'blocked' ? route.problem : 'Fleet runs at this home itself, so it cannot look at it from outside';
  return Promise.resolve({ problem });
}

/** Connects from here to the public address of each home, and lists the ports that answer. */
export const checkHomePorts: FleetTask = async (database, settings, signal, reads) => {
  const gateways = database.select().from(machine).where(eq(machine.isHomeGateway, true)).all();
  if (gateways.length === 0) return { skipped: 'No home has a gateway that can say what its public address is' };
  const problems: string[] = [];
  for (const gatewayMachine of gateways) {
    const problem = await checkHome(database, gatewayMachine, { settings, signal, reads });
    if (problem) problems.push(problem);
  }
  if (problems.length > 0) throw new Error(problems.join('. '));
  return undefined;
};
