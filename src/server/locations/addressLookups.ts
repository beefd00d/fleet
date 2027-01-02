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
import { findGeoLiteNetwork } from '../integrations/geoLite';
import { describeError, writeLog } from '../log';
import { isOnInternet, normalizeAddress } from '../machines/addressScope';
import type { WorkerSettings } from '../settings';
import { readFallbackDatabase } from './fallbackDatabase';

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
  { now = Date.now(), savedOnly = false }: { now?: number; savedOnly?: boolean | undefined } = {},
): Promise<AddressFacts | null> {
  if (!isOnInternet(address) || readIplocateKey(settings).state !== 'set') return null;
  const saved = database
    .select({ ...factColumns, lookedUpAt: addressLookup.lookedUpAt })
    .from(addressLookup)
    .where(and(eq(addressLookup.address, normalizeAddress(address)), eq(addressLookup.source, 'iplocate')))
    .get();
  if (saved && now - saved.lookedUpAt.getTime() < freshMilliseconds) {
    const { lookedUpAt: _lookedUpAt, ...facts } = saved;
    return facts;
  }
  if (savedOnly) return null;
  const check = readIplocateCheck(database);
  const hasJustFailed =
    check !== null && check.problems.length > 0 && now - Date.parse(check.checkedAt) < pauseAfterFailureMilliseconds;
  if (hasJustFailed) return null;
  const answer = await askAndSave(database, settings, address);
  if (answer) saveOutcome(database, answer.problem);
  return answer?.facts ?? null;
}

type Answer = { facts: AddressFacts; problem: null } | { facts: null; problem: string };

/** The only place from which an address of a machine is sent. Null when nothing was asked, or when the key was replaced or removed meanwhile. */
async function askAndSave(
  database: Database,
  settings: IplocateSettings,
  text: string,
  signal?: AbortSignal,
): Promise<Answer | null> {
  const saved = readIplocateKey(settings);
  if (!isOnInternet(text) || saved.state !== 'set') return null;
  const address = normalizeAddress(text);
  let facts: AddressFacts;
  try {
    facts = await askIplocate({
      service: settings.FLEET_IPLOCATE_ADDRESS,
      key: saved.access.key,
      address,
      signal,
    });
  } catch (error) {
    if (!(error instanceof IplocateError)) throw error;
    writeLog('warning', 'iplocate.io could not be contacted', { error: error.message });
    return isStillInUse(settings, saved.access) ? { facts: null, problem: error.message } : null;
  }
  if (!isStillInUse(settings, saved.access)) return null;
  try {
    const values = { ...facts, source: 'iplocate' as const, lookedUpAt: new Date() };
    database
      .insert(addressLookup)
      .values({ address, ...values })
      .onConflictDoUpdate({ target: addressLookup.address, set: { ...values, updatedAt: new Date() } })
      .run();
  } catch (error) {
    // The answer is good all the same, for example on a full disk.
    writeLog('warning', 'The result from iplocate.io could not be saved', { error: describeError(error) });
  }
  return { facts, problem: null };
}

function saveOutcome(database: Database, problem: string | null) {
  try {
    saveLookupOutcome(database, problem);
  } catch (error) {
    writeLog('warning', 'The outcome of a lookup at iplocate.io could not be saved', { error: describeError(error) });
  }
}

/**
 * The public addresses of all machines that are not at home, because Fleet never looks up where the owner lives. With the time of the last answer
 * of iplocate.io.
 */
const listLookedUpAddresses = (database: Database) =>
  database
    .select({ address: machineAddress.address, lookedUpAt: addressLookup.lookedUpAt })
    .from(machineAddress)
    .innerJoin(machine, eq(machineAddress.machineId, machine.id))
    .leftJoin(
      addressLookup,
      and(eq(addressLookup.address, machineAddress.address), eq(addressLookup.source, 'iplocate')),
    )
    .where(and(eq(machineAddress.scope, 'public'), eq(machineAddress.status, 'active'), ne(machine.hosting, 'home')));

/** Stops when a whole group fails, because the next requests would most likely fail too. One address that fails does not stop the others. */
async function askForAll(database: Database, settings: IplocateSettings, addresses: string[], signal: AbortSignal) {
  for (let start = 0; start < addresses.length; start += requestsAtOnce) {
    const answers = await Promise.all(
      addresses.slice(start, start + requestsAtOnce).map((address) => askAndSave(database, settings, address, signal)),
    );
    const asked = answers.filter((answer) => answer !== null);
    if (asked.length === 0) return;
    const hasWorked = asked.some(({ facts }) => facts !== null);
    saveOutcome(database, hasWorked ? null : (asked[0]?.problem ?? null));
    if (!hasWorked) return;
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
        eq(addressLookup.source, 'iplocate'),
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

/** Writes down the networks that GeoLite2 knows again, for addresses without an answer of iplocate.io. Asks only a file on this machine. */
export function renewLocalNetworks(database: Database, settings: Pick<WorkerSettings, 'FLEET_DATA_DIRECTORY'>) {
  const addresses = readFallbackDatabase(database) === 'geolite2' ? listAddressesWithoutAnswer(database) : [];
  database.transaction((transaction) => {
    transaction.delete(addressLookup).where(eq(addressLookup.source, 'geolite2')).run();
    saveLocalNetworks(transaction, settings, addresses);
  });
}

/** The same for addresses that are new. `tried` has those that this process looked up, also the ones that the database does not know. */
export function findNewLocalNetworks(
  database: Database,
  settings: Pick<WorkerSettings, 'FLEET_DATA_DIRECTORY'>,
  tried: Set<string>,
) {
  if (readFallbackDatabase(database) !== 'geolite2') return;
  const added = listAddressesWithoutAnswer(database).filter((address) => !tried.has(address));
  added.forEach((address) => tried.add(address));
  saveLocalNetworks(database, settings, added);
}

const listAddressesWithoutAnswer = (database: Database) =>
  listLookedUpAddresses(database)
    .all()
    .filter(({ address, lookedUpAt }) => !lookedUpAt && isOnInternet(address))
    .map(({ address }) => address);

function saveLocalNetworks(
  database: Pick<Database, 'insert'>,
  { FLEET_DATA_DIRECTORY: directory }: Pick<WorkerSettings, 'FLEET_DATA_DIRECTORY'>,
  addresses: string[],
) {
  try {
    for (const address of addresses) {
      const network = findGeoLiteNetwork(directory, address);
      if (!network) continue;
      database
        .insert(addressLookup)
        .values({ address, ...network, source: 'geolite2', lookedUpAt: new Date() })
        .onConflictDoNothing()
        .run();
    }
  } catch (error) {
    writeLog('warning', 'The networks of addresses could not be read from GeoLite2', { error: describeError(error) });
  }
}
