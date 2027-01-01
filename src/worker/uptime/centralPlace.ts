import { lookup, Resolver } from 'node:dns/promises';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { connect, isIP, isIPv6 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { TLSSocket } from 'node:tls';
import { describeAddress, normalizeAddress } from '../../server/machines/addressScope';
import { commandEnvironment } from '../ssh';
import { runCommand } from '../runCommand';
import { mostHeaderBytes, readPing, tooManyHeaders } from './batchScript';
import {
  cannotLookUp,
  createUnusedName,
  PlaceProblem,
  type Lookup,
  type Place,
  type Probe,
  type ProbeAnswer,
} from './place';

type HttpProbe = Extract<Probe, { type: 'http' }>;
type TcpProbe = Extract<Probe, { type: 'tcp' }>;

const hasIpv6 = () =>
  Object.values(networkInterfaces())
    .flat()
    .some((entry) => entry?.family === 'IPv6' && describeAddress(entry.address).scope !== null);

/** The machine that Fleet runs on. It asks with Node, because the image of the worker has no curl. */
export const createCentralPlace = (machine: Pick<Place, 'machineId' | 'name' | 'ownAddresses'>): Place => ({
  ...machine,
  resolve: resolveHost,
  ask: (probe, signal) => {
    if (probe.type === 'http') return askWeb(probe, signal);
    return probe.type === 'tcp' ? askPort(probe, signal) : askPing(probe, signal);
  },
  close: () => undefined,
});

const lookupMilliseconds = 5000;
const proofMilliseconds = 3000;
/** The name server answered that there is no such address, or the name can have none. */
const emptyCodes: readonly string[] = ['ENODATA', 'ENOTFOUND', 'EBADNAME'];
const hasCode = (error: unknown): error is NodeJS.ErrnoException => error instanceof Error && 'code' in error;

/** The addresses that the name server of this machine gives. Null without an answer. */
async function askNameServer(host: string, signal: AbortSignal, limitMilliseconds: number): Promise<string[] | null> {
  // Not `lookup` at first, which does not tell a name without an address from a name server without an answer, and can do only four at once.
  const resolver = new Resolver({ timeout: limitMilliseconds / 2, tries: 2 });
  const stop = () => resolver.cancel();
  const limit = setTimeout(stop, limitMilliseconds);
  signal.addEventListener('abort', stop, { once: true });
  try {
    const found = await Promise.all(
      [resolver.resolve4(host), resolver.resolve6(host)].map((answer) =>
        answer.catch((error: unknown) => {
          if (hasCode(error)) return emptyCodes.includes(error.code ?? '') ? [] : null;
          throw error;
        }),
      ),
    );
    const addresses = found.flatMap((some) => some ?? []);
    return addresses.length === 0 && found.includes(null) ? null : addresses;
  } finally {
    clearTimeout(limit);
    signal.removeEventListener('abort', stop);
  }
}

/** With the search domains and /etc/hosts of this machine, as its programs do it. Null without an answer. */
const askSystem = (host: string): Promise<string[] | null> =>
  lookup(host, { all: true }).then(
    (found) => found.map(({ address }) => address),
    (error: unknown) => {
      if (!hasCode(error)) throw error;
      return error.code === 'ENOTFOUND' ? [] : null;
    },
  );

async function findAddresses(host: string, signal: AbortSignal): Promise<string[] | null> {
  if (isIP(host) > 0) return [host];
  const found = await askNameServer(host, signal, lookupMilliseconds);
  // A short name is of the tailnet, and only the search domains make it complete.
  return found?.length === 0 || (found === null && !host.includes('.')) ? askSystem(host) : found;
}

async function resolveHost(host: string, signal: AbortSignal): Promise<Lookup> {
  const found = await findAddresses(host, signal);
  signal.throwIfAborted();
  if (found === null) {
    const canLookUp = (await askNameServer(createUnusedName(), signal, proofMilliseconds)) !== null;
    if (!canLookUp) throw new PlaceProblem(cannotLookUp);
    return { addresses: [], isAnswered: false };
  }
  const canUseIpv6 = hasIpv6();
  const addresses = found.map((address) => {
    const isSix = isIPv6(address);
    return {
      address,
      family: isSix ? ('ipv6' as const) : ('ipv4' as const),
      route: isSix && !canUseIpv6 ? ('no_route' as const) : ('usable' as const),
    };
  });
  return { addresses, isAnswered: true };
}

const reasons: Readonly<Record<string, string>> = {
  ECONNREFUSED: 'The connection was refused',
  ECONNRESET: 'The connection was cut off',
  EHOSTUNREACH: 'The machine cannot be reached',
  ETIMEDOUT: 'No answer in time',
  HPE_HEADER_OVERFLOW: tooManyHeaders,
  CERT_HAS_EXPIRED: 'The certificate has expired',
  ERR_TLS_CERT_ALTNAME_INVALID: 'The certificate is for another name',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'The certificate is not from a known authority',
  SELF_SIGNED_CERT_IN_CHAIN: 'The certificate is not from a known authority',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'The certificate comes without the ones between it and its authority',
};

/** What Node says of a wrong call or when Fleet has no files or memory left, and not of an answer. */
const ownFault = /^$|^ERR_(?!SSL_|TLS_)|^(EMFILE|ENFILE|ENOBUFS|ENOMEM|EAGAIN)$/;
const noConnection: readonly string[] = ['ENETUNREACH', 'EADDRNOTAVAIL'];

/** Throws for an error that no answer of the world explains. */
function describeFailure(error: NodeJS.ErrnoException): ProbeAnswer {
  const { code = '' } = error;
  if (ownFault.test(code)) throw error;
  if (noConnection.includes(code)) return { kind: 'unknown', reason: 'Fleet has no connection to this network' };
  return { kind: 'failed', reason: reasons[code] ?? `No usable answer${/^\w+$/.test(code) ? ` (${code})` : ''}` };
}

/**
 * An answer is its status, all of its headers, and the first part of the page or its end. That is also what the curl of the other machines is
 * asked for, so that all places say the same.
 */
function askWeb({ url, address, verifyTls, timeoutMilliseconds }: HttpProbe, signal: AbortSignal) {
  const limit = AbortSignal.timeout(timeoutMilliseconds);
  return new Promise<ProbeAnswer>((resolve, reject) => {
    const startedAt = performance.now();
    const family = isIPv6(address) ? 6 : 4;
    const fail = (error: Error) => {
      try {
        resolve(limit.aborted ? { kind: 'failed', reason: 'No answer in time' } : describeFailure(error));
      } catch (fault) {
        reject(fault);
      }
    };
    const request = (url.protocol === 'https:' ? requestHttps : requestHttp)(url, {
      agent: false,
      headers: { 'User-Agent': 'Fleet', Accept: '*/*' },
      maxHeaderSize: mostHeaderBytes,
      rejectUnauthorized: verifyTls,
      signal: AbortSignal.any([signal, limit]),
      // The address that was looked at, and never what DNS says a moment later.
      lookup: (_host, options, callback) => {
        if (options.all) callback(null, [{ address, family }]);
        else callback(null, address, family);
      },
    });
    request.once('response', (response) => {
      const { statusCode = 0, socket, headers } = response;
      const answer: ProbeAnswer = {
        kind: 'answered',
        responseMs: Math.round(performance.now() - startedAt),
        statusCode,
        // Node reads the bytes of a header as one sign each.
        redirectTo: headers.location === undefined ? null : Buffer.from(headers.location, 'latin1').toString(),
        certificateExpiresAt: readExpiry(socket),
      };
      const finish = () => {
        resolve(answer);
        // A page can be large, and only the status counts.
        response.destroy();
      };
      response.once('data', finish).once('end', finish).on('error', fail);
    });
    // Without this, Node drops such an answer without a word. Fleet asked for no other protocol.
    request.once('upgrade', ({ statusCode = 0 }, socket) => {
      socket.destroy();
      resolve({ kind: 'answered', responseMs: Math.round(performance.now() - startedAt), statusCode });
    });
    request.on('error', fail);
    request.once('close', () => resolve({ kind: 'failed', reason: 'The connection was closed without an answer' }));
    request.end();
  });
}

function readExpiry(socket: unknown): Date | null {
  if (!(socket instanceof TLSSocket)) return null;
  const expiresAt = new Date(socket.getPeerCertificate().valid_to);
  return Number.isNaN(expiresAt.getTime()) ? null : expiresAt;
}

const askPort = ({ address, port, timeoutMilliseconds }: TcpProbe, signal: AbortSignal) =>
  new Promise<ProbeAnswer>((resolve, reject) => {
    const startedAt = performance.now();
    const socket = connect({ host: address, port, signal });
    const timer = setTimeout(() => finish({ kind: 'failed', reason: 'No answer in time' }), timeoutMilliseconds);
    const finish = (answer: ProbeAnswer) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    socket.once('connect', () => finish({ kind: 'answered', responseMs: Math.round(performance.now() - startedAt) }));
    socket.on('error', (error) => {
      try {
        finish(describeFailure(error));
      } catch (fault) {
        clearTimeout(timer);
        reject(fault);
      }
    });
  });

const pingProgram = 'ping';
const extraMilliseconds = 2000;

async function askPing({ address, timeoutMilliseconds }: Probe, signal: AbortSignal): Promise<ProbeAnswer> {
  const seconds = String(Math.ceil(timeoutMilliseconds / 1000));
  const parameters = ['-n', '-q', '-c', '3', '-i', '0.3', '-w', seconds, normalizeAddress(address)];
  try {
    const { output, problems } = await runCommand(pingProgram, parameters, {
      environment: commandEnvironment({ directory: '/' }),
      signal,
      timeoutMilliseconds: timeoutMilliseconds + extraMilliseconds,
    });
    return readPing(`${output}\n${problems}`);
  } catch (error) {
    if (!hasCode(error) || error.code !== 'ENOENT') throw error;
    return { kind: 'excluded', reason: 'The program ping does not work here' };
  }
}
