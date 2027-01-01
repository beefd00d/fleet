import { and, eq, lt, ne, notInArray } from 'drizzle-orm';
import type { Database } from '../database/connection';
import { addressLookup, machine, machineAddress } from '../database/schema';
import { askIplocate, IplocateError, type AddressFacts } from '../integrations/iplocate';
import {
  isStillInUse,
  readIplocateCheck,
  readIplocateKey,
  saveLookupOutcome,
  type IplocateSettings,
} from '../integrations/iplocateAccess';
import { describeError, writeLog } from '../log';
import { isOnInternet, normalizeAddress } from '../machines/addressScope';

const hourMilliseconds = 60 * 60_000;
/** Less than a day, so that the daily refresh asks for every address again, and one that is run again at once asks for none. */
const freshMilliseconds = 12 * hourMilliseconds;
/** How long an address stays that no machine has, such as one that the owner looked up and did not add. */
const keptWithoutMachineMilliseconds = 24 * hourMilliseconds;
/** After a failure, so that the owner does not wait for the time limit at each step of a form. */
const pauseAfterFailureMilliseconds = 10 * 60_000;
const requestsAtOnce = 10;

const factColumns = {
  country: addressLookup.country,
  region: addressLookup.region,
  city: addressLookup.city,
  networkNumber: addressLookup.networkNumber,
  networkName: addressLookup.networkName,
  isHosting: addressLookup.isHosting,
  hostingProvider: addressLookup.hostingProvider,
  hostingRegion: addressLookup.hostingRegion,
  hostingService: addressLookup.hostingService,
};

/**
 * What iplocate.io says about an address, from the last 12 hours or asked for now. Null without a key, for an address that is not on
 * the internet, and when the service gives no answer. Never throws for a failure of the service.
 */
export async function findAddressFacts(
  database: Database,
  settings: IplocateSettings,
  address: string,
  now = Date.now(),
): Promise<AddressFacts | null> {
  if (!isOnInternet(address) || readIplocateKey(settings).state !== 'set') return null;
  const saved = database
    .select({ ...factColumns, lookedUpAt: addressLookup.lookedUpAt })
    .from(addressLookup)
    .where(eq(addressLookup.address, normalizeAddress(address)))
    .get();
  if (saved && now - saved.lookedUpAt.getTime() < freshMilliseconds) {
    const { lookedUpAt: _lookedUpAt, ...facts } = saved;
    return facts;
  }
  const check = readIplocateCheck(database);
  const hasJustFailed =
    check !== null && check.problems.length > 0 && now - Date.parse(check.checkedAt) < pauseAfterFailureMilliseconds;
  return hasJustFailed ? null : askAndSave(database, settings, address);
}

/** The only place from which an address of a machine is sent. */
async function askAndSave(
  database: Database,
  settings: IplocateSettings,
  text: string,
  signal?: AbortSignal,
): Promise<AddressFacts | null> {
  const saved = readIplocateKey(settings);
  if (!isOnInternet(text) || saved.state !== 'set') return null;
  const address = normalizeAddress(text);
  let facts: AddressFacts | null = null;
  let problem: string | null = null;
  try {
    facts = await askIplocate({
      service: settings.FLEET_IPLOCATE_ADDRESS,
      key: saved.access.key,
      address,
      signal,
    });
  } catch (error) {
    if (!(error instanceof IplocateError)) throw error;
    problem = error.message;
    writeLog('warning', 'iplocate.io could not be asked', { error: problem });
  }
  if (!isStillInUse(settings, saved.access)) return null;
  try {
    saveLookupOutcome(database, problem);
    if (facts) {
      const values = { ...facts, lookedUpAt: new Date() };
      database
        .insert(addressLookup)
        .values({ address, ...values })
        .onConflictDoUpdate({ target: addressLookup.address, set: { ...values, updatedAt: new Date() } })
        .run();
    }
  } catch (error) {
    // The answer is good all the same, for example on a full disk.
    writeLog('warning', 'What iplocate.io said could not be saved', { error: describeError(error) });
  }
  return facts;
}

/** The public addresses of all machines that are not at home: Fleet never looks up where the owner lives. */
const listLookedUpAddresses = (database: Database) =>
  database
    .select({ address: machineAddress.address, lookedUpAt: addressLookup.lookedUpAt })
    .from(machineAddress)
    .innerJoin(machine, eq(machineAddress.machineId, machine.id))
    .leftJoin(addressLookup, eq(addressLookup.address, machineAddress.address))
    .where(and(eq(machineAddress.scope, 'public'), eq(machineAddress.status, 'active'), ne(machine.hosting, 'home')));

/** Stops at the first failure, because the next requests would most likely fail too. */
async function askForAll(database: Database, settings: IplocateSettings, addresses: string[], signal: AbortSignal) {
  for (let start = 0; start < addresses.length; start += requestsAtOnce) {
    const answers = await Promise.all(
      addresses.slice(start, start + requestsAtOnce).map((address) => askAndSave(database, settings, address, signal)),
    );
    if (answers.includes(null)) return;
  }
}

/** Asks again about each address of the machines, and forgets those that no machine has any more. */
export async function refreshAddressFacts(
  database: Database,
  settings: IplocateSettings,
  signal: AbortSignal,
  now = Date.now(),
) {
  if (readIplocateKey(settings).state !== 'set') return;
  const known = listLookedUpAddresses(database).all();
  database
    .delete(addressLookup)
    .where(
      and(
        lt(addressLookup.lookedUpAt, new Date(now - keptWithoutMachineMilliseconds)),
        notInArray(
          addressLookup.address,
          known.map(({ address }) => address),
        ),
      ),
    )
    .run();
  const outdated = known.filter(
    ({ address, lookedUpAt }) =>
      isOnInternet(address) && (!lookedUpAt || now - lookedUpAt.getTime() >= freshMilliseconds),
  );
  await askForAll(
    database,
    settings,
    outdated.map(({ address }) => address),
    signal,
  );
}

/**
 * Asks about addresses that were never looked up, so that a new one does not wait for the next daily run. `tried` has those that this process
 * asked for, because one without an answer would otherwise be asked for again every second.
 */
export async function lookUpNewAddressFacts(
  database: Database,
  settings: IplocateSettings,
  tried: Set<string>,
  signal: AbortSignal,
) {
  const added = listLookedUpAddresses(database)
    .all()
    .filter(({ address, lookedUpAt }) => !lookedUpAt && !tried.has(address) && isOnInternet(address))
    .map(({ address }) => address);
  // Without a key they stay untried, and are looked up as soon as there is one.
  if (added.length === 0 || readIplocateKey(settings).state === 'missing') return;
  added.forEach((address) => tried.add(address));
  await askForAll(database, settings, added, signal);
}
