import { and, eq, inArray, notInArray } from 'drizzle-orm';
import { serverTag, type ChangeResult, type JoinKey, type TailnetMachine } from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { machine, machineAddress } from '../database/schema';
import { recordEvent } from '../events/events';
import { connectToTailscale } from '../integrations/tailscale';
import {
  describeTailscaleFailure,
  readTailscaleClient,
  unreadableClientProblem,
} from '../integrations/tailscaleAccess';
import type { TailnetLookup } from '../integrations/tailnetNames';
import { describeError, writeLog } from '../log';
import type { WebSettings } from '../settings';
import { findSetupProblem } from '../ssh/access';
import { describeAddress } from './addressScope';

/** The owner has to open a console and log in there first. */
const joinKeyMinutes = 60;
/** Tailscale adds `-1` and so on to the name of a machine while an older one still has it. */
const nameEndings = ['', '-1', '-2', '-3'];

const isTailnetAddressOf = (machineId: string) =>
  and(eq(machineAddress.machineId, machineId), eq(machineAddress.scope, 'tailnet'));

export const isOnTailnet = (database: Reader, machineId: string) =>
  Boolean(
    database
      .select({ id: machineAddress.id })
      .from(machineAddress)
      .where(and(isTailnetAddressOf(machineId), eq(machineAddress.status, 'active')))
      .get(),
  );

/** The name and the addresses that the machine has now. It has other ones after it was installed again. */
export function saveTailnetMembership(
  transaction: Transaction,
  machineId: string,
  { tailnetName, addresses: found }: { tailnetName: string | null; addresses: string[] },
) {
  const target = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target) return;
  // The moment of the last change stays, because a form that the owner has open would otherwise be refused.
  transaction.update(machine).set({ tailnetName, updatedAt: target.updatedAt }).where(eq(machine.id, machineId)).run();
  const addresses = found.map(describeAddress).filter(({ scope }) => scope === 'tailnet');
  transaction
    .update(machineAddress)
    .set({ status: 'missing', isPrimary: false })
    .where(
      and(
        isTailnetAddressOf(machineId),
        notInArray(
          machineAddress.address,
          addresses.map(({ address }) => address),
        ),
      ),
    )
    .run();
  const seenAt = new Date();
  const isSeen = { status: 'active', isPrimary: true, lastSeenAt: seenAt } as const;
  for (const { address, family } of addresses) {
    transaction
      .insert(machineAddress)
      .values({ machineId, address, family, scope: 'tailnet', source: 'detected', firstSeenAt: seenAt, ...isSeen })
      .onConflictDoUpdate({ target: [machineAddress.machineId, machineAddress.address], set: isSeen })
      .run();
  }
}

/** Makes the key for a machine that the owner joins by hand. The answer is the only place where it is. */
export async function createJoinKey(
  database: Reader,
  machineId: string,
  settings: WebSettings,
): Promise<ChangeResult<JoinKey>> {
  const problem = findSetupProblem(database, machineId, settings);
  if (problem) return { ok: false, problem };
  const saved = readTailscaleClient(settings);
  if (saved.state === 'missing') {
    return { ok: false, problem: 'Tailscale is not set up. Enter its client in Settings > Integrations' };
  }
  if (saved.state === 'unreadable') return { ok: false, problem: unreadableClientProblem };
  try {
    const { FLEET_TAILSCALE_ADDRESS: address } = settings;
    const tailscale = await connectToTailscale({ address, client: saved.client });
    return { ok: true, authKey: await tailscale.createServerKey(joinKeyMinutes), validMinutes: joinKeyMinutes };
  } catch (error) {
    return describeTailscaleFailure(error);
  }
}

interface Search {
  machineId: string;
  lookUp: TailnetLookup;
}

interface TailnetName {
  tailnetName: string;
  addresses: string[];
}

/** The part after the name of a machine, or null. The full name of the central machine ends with it. */
export function readTailnetSuffix(database: Reader): string | null {
  const central = database.select().from(machine).where(eq(machine.isCentral, true)).get();
  return central?.tailnetName?.split('.').slice(1).join('.') || null;
}

/** Every name that the machine can have on the tailnet, with its addresses there. */
async function lookUpNames(
  database: Reader,
  { machineId, lookUp }: Search,
): Promise<ChangeResult<{ names: TailnetName[] }>> {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target?.name || target.isCentral) return { ok: false, problem: 'This machine has no name, or no longer exists' };
  const suffix = readTailnetSuffix(database);
  if (!suffix) {
    return { ok: false, problem: 'Fleet does not know the name of your tailnet yet. Enter the Tailscale address' };
  }
  try {
    const names = await Promise.all(
      nameEndings.map(async (ending) => {
        const tailnetName = `${target.name}${ending}.${suffix}`;
        const answer = (await lookUp(tailnetName)).map(describeAddress);
        return {
          tailnetName,
          addresses: answer.filter(({ scope }) => scope === 'tailnet').map(({ address }) => address),
        };
      }),
    );
    return { ok: true, names };
  } catch (error) {
    writeLog('warning', 'The names on the tailnet could not be looked up', { error: describeError(error) });
    return { ok: false, problem: 'Tailscale does not answer on the central machine. Enter the Tailscale address' };
  }
}

/** Which of the names is this machine. `isNew` when Fleet does not know all of its addresses yet. */
function chooseName(
  database: Reader,
  machineId: string,
  names: TailnetName[],
): ChangeResult<{ joined: TailnetName; isNew: boolean }> {
  const owners = new Map(
    database
      .select({ address: machineAddress.address, machineId: machineAddress.machineId })
      .from(machineAddress)
      .where(
        and(
          inArray(
            machineAddress.address,
            names.flatMap(({ addresses }) => addresses),
          ),
          eq(machineAddress.status, 'active'),
        ),
      )
      .all()
      .map((row) => [row.address, row.machineId]),
  );
  const isFree = (address: string) => !owners.has(address);
  const candidates = names.filter(
    ({ addresses }) =>
      addresses.length > 0 && addresses.every((address) => isFree(address) || owners.get(address) === machineId),
  );
  // After it was installed again, the machine from before can still be there under the same name.
  const added = candidates.filter(({ addresses }) => addresses.some(isFree));
  const [joined, ...others] = added.length > 0 ? added : candidates;
  if (!joined) {
    const target = database.select({ name: machine.name }).from(machine).where(eq(machine.id, machineId)).get();
    return {
      ok: false,
      problem: `The central machine sees no machine called ${target?.name} on the tailnet. Try again in a moment. If the machine is in the list of Tailscale, check that it has the tag ${serverTag}`,
    };
  }
  if (others.length > 0) {
    const all = [joined, ...others].map(({ tailnetName }) => tailnetName).join(' and ');
    return {
      ok: false,
      problem: `More than one machine could be this one: ${all}. Remove the old one in Tailscale, or enter the address`,
    };
  }
  return { ok: true, joined, isNew: added.length > 0 };
}

/** The address over which Fleet could reach the machine instead, or null. Saves nothing, and does not say why there is none. */
export async function suggestTailnetAddress(database: Reader, search: Search): Promise<string | null> {
  const answer = await lookUpNames(database, search);
  const choice = answer.ok ? chooseName(database, search.machineId, answer.names) : answer;
  // Fleet's containers reach only the IPv4 one.
  return choice.ok
    ? (choice.joined.addresses.find((address) => describeAddress(address).family === 'ipv4') ?? null)
    : null;
}

/** Finds a machine that has joined the tailnet by its name in Fleet, and saves its Tailscale addresses. */
export async function findOnTailnet(
  database: Database,
  { actor, ...search }: Search & { actor: string },
): Promise<ChangeResult<TailnetMachine>> {
  const { machineId } = search;
  const answer = await lookUpNames(database, search);
  if (!answer.ok) return answer;
  return database.transaction(
    (transaction): ChangeResult<TailnetMachine> => {
      const choice = chooseName(transaction, machineId, answer.names);
      if (!choice.ok) return choice;
      const { joined, isNew } = choice;
      saveTailnetMembership(transaction, machineId, joined);
      if (isNew) {
        recordEvent(transaction, {
          machineId,
          type: 'address_added',
          message: `Found on the tailnet as ${joined.tailnetName}: ${joined.addresses.join(' and ')}`,
          actor,
        });
      }
      const [first] = transaction
        .select({ addressId: machineAddress.id, address: machineAddress.address })
        .from(machineAddress)
        .where(and(isTailnetAddressOf(machineId), inArray(machineAddress.address, joined.addresses)))
        .orderBy(machineAddress.family)
        .all();
      if (!first) throw new Error('The addresses were not saved');
      return { ok: true, tailnetName: joined.tailnetName, ...first };
    },
    { behavior: 'immediate' },
  );
}
