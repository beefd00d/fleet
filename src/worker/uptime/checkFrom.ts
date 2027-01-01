import { normalizeAddress } from '../../server/machines/addressScope';
import { findAddressProblem } from '../../server/uptime/targetAddress';
import {
  addressFamilyLabels,
  hostOf,
  isExpectedStatus,
  readCheckedAddress,
  type AddressFamily,
  type MonitorCheck,
  type PlaceResult,
} from '../../shared';
import { PlaceProblem, type Place, type Probe, type ProbeAnswer, type SeenAddress } from './place';

const mostRedirects = 5;
const shortestQuestionMilliseconds = 500;
const redirectStatuses: readonly number[] = [301, 302, 303, 307, 308];

type Found = Pick<PlaceResult, 'ok' | 'isExcluded' | 'error'> & Partial<PlaceResult>;
/** Everything of a check but the places, which the caller has opened. */
export type CheckedTarget = Omit<MonitorCheck, 'placeIds'>;

const excluded = (error: string): Found => ({ ok: null, isExcluded: true, error });
const unknown = (error: string): Found => ({ ok: null, isExcluded: false, error });
const failed = (error: string, found: Partial<PlaceResult> = {}): Found => ({
  ...found,
  ok: false,
  isExcluded: false,
  error,
});

export const familiesOf = ({ addressFamily }: Pick<MonitorCheck, 'addressFamily'>): AddressFamily[] =>
  addressFamily === 'both' ? ['ipv4', 'ipv6'] : [addressFamily];

export interface CheckOptions {
  signal: AbortSignal;
  /** For names of the tailnet, which only the machine of Fleet is sure to know. */
  resolver: Pick<Place, 'resolve'>;
  /** When this place has to be done. After that it counts as one that could not check. */
  limit: AbortSignal;
}

/** Checks a target once from one place, each address family for itself. Never throws, unless the work has to stop. */
export async function checkFrom(
  place: Place,
  target: CheckedTarget,
  { signal, resolver, limit }: CheckOptions,
): Promise<PlaceResult[]> {
  const families = familiesOf(target);
  const describe = (family: AddressFamily, found: Found): PlaceResult => ({
    machineId: place.machineId,
    placeName: place.name,
    family,
    statusCode: null,
    responseMs: null,
    certificateExpiresAt: null,
    ...found,
  });
  const check = async () => {
    const host = target.type === 'http' ? hostOf(new URL(target.target)) : target.target;
    const seen = await lookUp(place, host, target, { signal, resolver });
    return Promise.all(
      families.map(async (family) =>
        describe(family, await checkFamily(place, target, { family, seen, signal, resolver })),
      ),
    );
  };
  try {
    return await Promise.race([check(), endWith(limit)]);
  } catch (error) {
    signal.throwIfAborted();
    const problem = error instanceof PlaceProblem ? error.message : 'This machine could not check';
    const say = error instanceof PlaceProblem && error.isLasting ? excluded : unknown;
    return families.map((family) => describe(family, say(problem)));
  }
}

const endWith = (limit: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    const end = () => reject(new PlaceProblem('This machine gave no answer in time'));
    if (limit.aborted) end();
    else limit.addEventListener('abort', end, { once: true });
  });

async function lookUp(
  place: Place,
  host: string,
  { reach }: CheckedTarget,
  { signal, resolver }: Pick<CheckOptions, 'signal' | 'resolver'>,
): Promise<SeenAddress[]> {
  if (reach === 'internet') return place.resolve(host, signal);
  const known = await resolver.resolve(host, signal);
  if (resolver === place) return known;
  // The machine of Fleet alone may have lost the names of the tailnet.
  if (known.length === 0) return place.resolve(host, signal);
  // The place only says how it gets to each of them. One that is refused is never sent there.
  const seen = await Promise.all(
    known.map(async (entry) =>
      findAddressProblem(entry.address, reach) === null ? place.resolve(entry.address, signal) : [entry],
    ),
  );
  return seen.flat();
}

interface FamilyOptions extends Pick<CheckOptions, 'signal' | 'resolver'> {
  family: AddressFamily;
  seen: SeenAddress[];
}

/** The address to ask, or what there is to say without asking. */
function chooseAddress(
  place: Place,
  { reach, addressFamily }: CheckedTarget,
  { family, seen, host }: { family: AddressFamily; seen: SeenAddress[]; host: string },
): { address: string } | Found {
  const label = addressFamilyLabels[family];
  const own = seen.filter((entry) => entry.family === family);
  if (own.length === 0) {
    // With both families, a name that has only one of them is normal. One with neither counts as one failure.
    const isOther = seen.length > 0 || family === 'ipv6';
    return addressFamily === 'both' && isOther
      ? excluded(`${host} has no ${label} address`)
      : failed(`${host} has no ${label} address`);
  }
  const problem = own.map(({ address }) => findAddressProblem(address, reach)).find((text) => text !== null);
  if (problem) return failed(problem);
  if (own.some(({ address, route }) => route === 'own' || place.ownAddresses.has(normalizeAddress(address)))) {
    return excluded('This is its own address, and that says nothing about visitors');
  }
  const usable = own.find(({ route }) => route === 'usable');
  if (usable) return { address: usable.address };
  return family === 'ipv6'
    ? excluded('This machine has no IPv6')
    : unknown('This machine has no connection to this network');
}

async function checkFamily(place: Place, target: CheckedTarget, options: FamilyOptions): Promise<Found> {
  const { type, timeoutSeconds, verifyTls } = target;
  const { family, signal, resolver } = options;
  const until = performance.now() + timeoutSeconds * 1000;
  let url = type === 'http' ? new URL(target.target) : null;
  let seen = options.seen;
  let certificateExpiresAt: string | null = null;
  let responseMs = 0;
  for (let redirects = 0; ; redirects += 1) {
    const host = url ? hostOf(url) : target.target;
    const chosen = chooseAddress(place, target, { family, seen, host });
    if (!('address' in chosen)) return { ...chosen, certificateExpiresAt };
    const timeoutMilliseconds = redirects === 0 ? timeoutSeconds * 1000 : until - performance.now();
    if (timeoutMilliseconds < shortestQuestionMilliseconds)
      return failed('No answer in time', { certificateExpiresAt });
    const { address } = chosen;
    const probe: Probe = url
      ? { type: 'http', url, address, verifyTls, timeoutMilliseconds }
      : type === 'tcp' && target.port !== null
        ? { type: 'tcp', address, port: target.port, timeoutMilliseconds }
        : { type: 'ping', address, timeoutMilliseconds };
    const answer = await place.ask(probe, signal);
    if (!url || answer.kind !== 'answered') {
      return { ...judgeAnswer(target, answer), certificateExpiresAt };
    }
    responseMs += answer.responseMs ?? 0;
    const statusCode = answer.statusCode ?? 0;
    // Only of the address that the owner entered, and not of where it leads.
    if (redirects === 0) certificateExpiresAt = answer.certificateExpiresAt?.toISOString() ?? null;
    const found = { statusCode, responseMs, certificateExpiresAt };
    const isRedirect = redirectStatuses.includes(statusCode) && Boolean(answer.redirectTo);
    if (!target.followRedirects || !isRedirect) {
      return isExpectedStatus(statusCode, target.expectedStatus)
        ? { ...found, ok: true, isExcluded: false, error: null }
        : failed(`It answered with ${statusCode}`, found);
    }
    if (redirects === mostRedirects) return failed('It leads from one address to the next without an end', found);
    const next = readRedirect(answer.redirectTo ?? '', url);
    if (!next) return failed('It leads to an address that Fleet does not ask', found);
    url = next;
    seen = await lookUp(place, hostOf(next), target, { signal, resolver });
    // A name without an address in a redirect is a broken site, for each family.
    if (!seen.some((entry) => entry.family === family)) {
      return failed(`It leads to ${hostOf(next)}, which has no ${addressFamilyLabels[family]} address`, found);
    }
  }
}

function readRedirect(text: string, from: URL): URL | null {
  return URL.canParse(text, from.href) ? readCheckedAddress(new URL(text, from.href).href) : null;
}

/** For a port and a ping. */
function judgeAnswer({ type, expect, port }: CheckedTarget, answer: ProbeAnswer): Found {
  if (answer.kind === 'unknown') return unknown(answer.reason);
  if (answer.kind === 'excluded') return excluded(answer.reason);
  const isClosedExpected = type === 'tcp' && expect === 'closed';
  if (answer.kind === 'failed') {
    return isClosedExpected ? { ok: true, isExcluded: false, error: null } : failed(answer.reason);
  }
  const found = { responseMs: answer.responseMs };
  return isClosedExpected
    ? failed(`Port ${port} is open, and it should be closed`, found)
    : { ...found, ok: true, isExcluded: false, error: null };
}
