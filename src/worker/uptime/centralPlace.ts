import { lookup } from 'node:dns/promises';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { connect, isIPv6 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { TLSSocket } from 'node:tls';
import { describeAddress, normalizeAddress } from '../../server/machines/addressScope';
import { commandEnvironment } from '../ssh';
import { runCommand } from '../runCommand';
import { readPing } from './batchScript';
import { PlaceProblem, type Place, type Probe, type ProbeAnswer, type SeenAddress } from './place';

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

async function resolveHost(host: string): Promise<SeenAddress[]> {
  let found: { address: string; family: number }[];
  try {
    found = await lookup(host, { all: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTFOUND') return [];
    throw new PlaceProblem('The name could not be looked up from here');
  }
  const canUseIpv6 = hasIpv6();
  return found.map(({ address }) => {
    const isSix = isIPv6(address);
    return { address, family: isSix ? 'ipv6' : 'ipv4', route: isSix && !canUseIpv6 ? 'no_route' : 'usable' };
  });
}

const reasons: Readonly<Record<string, string>> = {
  ECONNREFUSED: 'The connection was refused',
  ECONNRESET: 'The connection was cut off',
  EHOSTUNREACH: 'The machine cannot be reached',
  ETIMEDOUT: 'No answer in time',
  CERT_HAS_EXPIRED: 'The certificate has expired',
  ERR_TLS_CERT_ALTNAME_INVALID: 'The certificate is for another name',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'The certificate is not from a known authority',
  SELF_SIGNED_CERT_IN_CHAIN: 'The certificate is not from a known authority',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'The certificate comes without the ones between it and its authority',
};

function describeFailure({ code = '' }: NodeJS.ErrnoException): ProbeAnswer {
  if (code === 'ENETUNREACH') return { kind: 'unknown', reason: 'Fleet has no connection to this network' };
  return { kind: 'failed', reason: reasons[code] ?? `No usable answer${/^\w+$/.test(code) ? ` (${code})` : ''}` };
}

function askWeb({ url, address, verifyTls, timeoutMilliseconds }: HttpProbe, signal: AbortSignal) {
  const limit = AbortSignal.timeout(timeoutMilliseconds);
  return new Promise<ProbeAnswer>((resolve) => {
    const startedAt = performance.now();
    const family = isIPv6(address) ? 6 : 4;
    const request = (url.protocol === 'https:' ? requestHttps : requestHttp)(url, {
      agent: false,
      headers: { 'User-Agent': 'Fleet', Accept: '*/*' },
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
      resolve({
        kind: 'answered',
        responseMs: Math.round(performance.now() - startedAt),
        statusCode,
        redirectTo: headers.location ?? null,
        certificateExpiresAt: readExpiry(socket),
      });
      // A page can be large, and only the status counts.
      response.destroy();
    });
    request.on('error', (error) =>
      resolve(limit.aborted ? { kind: 'failed', reason: 'No answer in time' } : describeFailure(error)),
    );
    request.end();
  });
}

function readExpiry(socket: unknown): Date | null {
  if (!(socket instanceof TLSSocket)) return null;
  const expiresAt = new Date(socket.getPeerCertificate().valid_to);
  return Number.isNaN(expiresAt.getTime()) ? null : expiresAt;
}

const askPort = ({ address, port, timeoutMilliseconds }: TcpProbe, signal: AbortSignal) =>
  new Promise<ProbeAnswer>((resolve) => {
    const startedAt = performance.now();
    const socket = connect({ host: address, port, signal });
    const timer = setTimeout(() => finish({ kind: 'failed', reason: 'No answer in time' }), timeoutMilliseconds);
    const finish = (answer: ProbeAnswer) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    socket.once('connect', () => finish({ kind: 'answered', responseMs: Math.round(performance.now() - startedAt) }));
    socket.on('error', (error) => finish(describeFailure(error)));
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
  } catch {
    return { kind: 'excluded', reason: 'The program ping does not work here' };
  }
}
