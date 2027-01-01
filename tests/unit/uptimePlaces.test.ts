import { spawn } from 'node:child_process';
import { createSocket, type Socket as DatagramSocket } from 'node:dgram';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, Socket, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { batchCommand, readAnswerLine, writeBatchInput, type Question } from '../../src/worker/uptime/batchScript';
import { createCentralPlace } from '../../src/worker/uptime/centralPlace';
import { checkFrom, faultOfFleet, type CheckedTarget } from '../../src/worker/uptime/checkFrom';
import { PlaceProblem, type Place, type ProbeAnswer } from '../../src/worker/uptime/place';
import { createRemotePlace } from '../../src/worker/uptime/remotePlace';
import { parseWorkerSettings } from '../../src/server/settings';
import type { Access } from '../../src/server/ssh/access';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import { createDatabase, createTemporaryDirectory } from '../testDatabase';

const dnsServer = vi.hoisted(() => ({ address: '' }));
vi.mock('node:dns/promises', async (load) => {
  const real = await load<typeof import('node:dns/promises')>();
  return {
    ...real,
    Resolver: class extends real.Resolver {
      constructor(options?: ConstructorParameters<typeof real.Resolver>[0]) {
        super(options);
        if (dnsServer.address) this.setServers([dnsServer.address]);
      }
    },
  };
});

const { signal } = new AbortController();
const outside = '192.0.2.10';
const loopback = '127.0.0.1';
const central = createCentralPlace({ machineId: '1', name: 'atlas', ownAddresses: new Set() });

const probed: string[] = [];
/** The real place, but that the address of the examples leads to the server of this test. Loopback itself is refused as anywhere. */
const place: Place = {
  ...central,
  resolve: (host, stop) =>
    host.endsWith('.example.dev')
      ? Promise.resolve({ addresses: [{ address: outside, family: 'ipv4', route: 'usable' }], isAnswered: true })
      : central.resolve(host, stop),
  ask: (probe, stop) => {
    probed.push(probe.address);
    return central.ask({ ...probe, address: probe.address === outside ? loopback : probe.address }, stop);
  },
};

let server: Server;
let port: number;
const seen: string[] = [];
const targets: Record<string, string> = {
  '/hop': '/',
  '/first': '/second',
  '/second': 'http://other.example.dev:PORT/third',
  '/third': '/',
  '/loop': '/loop',
  '/letters': Buffer.from('/café', 'utf8').toString('latin1'),
  '/to-loopback': 'http://127.0.0.1:PORT/',
  '/to-link-local': 'http://169.254.169.254/',
  '/to-private': 'http://10.0.0.5/',
  '/to-docker': 'http://172.17.0.1/',
  '/to-tailnet': 'http://100.64.0.9/',
  '/to-loopback-six': 'http://[::1]:PORT/',
  '/to-file': 'file:///etc/passwd',
  '/to-login': 'http://user:word@shop.example.dev/',
};

beforeAll(async () => {
  server = createServer((request, response) => {
    const path = request.url ?? '';
    seen.push(path);
    const target = targets[path]?.replace('PORT', String(port));
    if (target) response.writeHead(302, { location: target }).end();
    else if (path === '/large') response.writeHead(200).end('x'.repeat(3_000_000));
    else if (path === '/many-headers') response.writeHead(200, { 'x-many': Array(60).fill('x'.repeat(1000)) }).end('x');
    else if (path === '/too-many-headers')
      response.writeHead(200, { 'x-many': Array(290).fill('x'.repeat(1000)) }).end('x');
    else if (path === '/other-protocol')
      response.socket?.end('HTTP/1.1 101 Switching Protocols\r\nupgrade: example\r\nconnection: upgrade\r\n\r\n');
    else if (path === '/no-page') response.writeHead(204).end();
    else if (path === '/half') response.writeHead(200, { 'content-length': '100' }).write('x');
    else if (path === '/only-headers') response.writeHead(200).flushHeaders();
    else if (path === '/slow-headers') response.socket?.write('HTTP/1.1 200 OK\r\nx-one: 1\r\n');
    else if (path === '/continue') response.writeContinue();
    else response.writeHead(200).end('page');
  });
  await new Promise<void>((resolve) => server.listen(0, loopback, resolve));
  ({ port } = server.address() as AddressInfo);
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const faults: unknown[] = [];
afterEach(() => void faults.splice(0));
const check = async (path: string, values: Partial<CheckedTarget> = {}, from = place) => {
  const target: CheckedTarget = {
    type: 'http',
    target: `http://shop.example.dev:${port}${path}`,
    port: null,
    addressFamily: 'ipv4',
    expect: 'up',
    expectedStatus: ['200'],
    followRedirects: true,
    verifyTls: true,
    reach: 'internet',
    timeoutSeconds: 2,
    ...values,
  };
  const [result] = await checkFrom(from, target, {
    signal,
    resolver: from,
    limit: AbortSignal.timeout(20_000),
    onFault: (error) => faults.push(error),
  });
  return result;
};

describe('the machine of Fleet', () => {
  it.each(['/hop', '/first', '/letters'])('follows the redirect of %s', async (path) => {
    expect(await check(path)).toMatchObject({ ok: true, statusCode: 200, error: null });
    expect(faults).toEqual([]);
  });

  it('asks for the address of a redirect with letters outside of English as it was sent', async () => {
    await check('/letters');
    expect(seen).toContain('/caf%C3%A9');
  });

  it('stops a redirect without an end', async () => {
    expect(await check('/loop')).toMatchObject({
      ok: false,
      error: expect.stringContaining('without an end') as string,
    });
  });

  it.each(Object.keys(targets).filter((path) => path.startsWith('/to-')))(
    'never asks where %s leads, and says that the site is at fault',
    async (path) => {
      probed.length = 0;
      expect(await check(path)).toMatchObject({
        ok: false,
        isExcluded: false,
      });
      // Only the address of the website itself.
      expect(probed).toEqual([outside]);
      expect(faults).toEqual([]);
    },
  );

  it('tells a fault of Fleet from an answer of the world, and reports it', async () => {
    const error = new RangeError('The value is out of range');
    const broken = { ...place, ask: () => Promise.reject(error) };
    expect(await check('/', {}, broken)).toMatchObject({ ok: null, isExcluded: false, error: faultOfFleet });
    expect(faults).toEqual([error]);
    faults.length = 0;
    // What the caller did wrong, such as the time that is no whole number.
    const fraction: Place = {
      ...place,
      ask: (probe, stop) => place.ask({ ...probe, timeoutMilliseconds: 10.5 }, stop),
    };
    expect(await check('/', {}, fraction)).toMatchObject({ error: faultOfFleet });
    expect(faults).toHaveLength(1);
  });
});

/** Runs the program for another machine here. */
const runScript = async (questions: readonly Question[], change = (command: string) => command) => {
  const child = spawn('sh', ['-c', change(batchCommand)], { env: { PATH: process.env.PATH } });
  let output = '';
  child.stdout.on('data', (part: Buffer) => (output += part.toString()));
  child.stdin.end(writeBatchInput(questions));
  await new Promise((resolve) => child.once('close', resolve));
  return output.trim().split('\n').map(readAnswerLine);
};

it('says at once that an answer with another protocol is not what was expected', async () => {
  expect(await check('/other-protocol')).toMatchObject({ ok: false, error: 'It answered with 101' });
});

it('finds a name of this machine that no name server knows', async () => {
  const { addresses } = await central.resolve('localhost', signal);
  expect(addresses.map(({ address }) => address)).toContain(loopback);
});

it('takes no lack of files for an answer', async () => {
  const error = Object.assign(new Error('too many open files'), { code: 'EMFILE' });
  const connecting = vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket) {
    process.nextTick(() => this.destroy(error));
    return this;
  });
  const probe = { type: 'tcp' as const, address: loopback, port, timeoutMilliseconds: 1000 };
  await expect(central.ask(probe, signal)).rejects.toBe(error);
  connecting.mockRestore();
});

it('reads the time when curl is too old to say how it ended', () => {
  const read = (text: string) => readAnswerLine(`H 1 ${text}`);
  const silent = { number: 1, answer: { kind: 'failed', reason: 'No answer in time' } };
  expect(read('200 0.1 - 0 20 10.001 10.0 ')).toEqual(silent);
  expect(read('000 0.0 - 0 0 10.001 10.0 ')).toEqual(silent);
  expect(read('204 0.1 - 0 20 0.100 10.0 ')).toMatchObject({ answer: { kind: 'answered', statusCode: 204 } });
});

describe('another machine over one session', () => {
  /** An `ssh` that runs the program here, and counts the logins and the sessions. */
  const openPlace = async (session: string) => {
    const programs = createTemporaryDirectory();
    const calls = join(programs, 'calls');
    writeFileSync(
      join(programs, 'ssh'),
      `#!/bin/sh\ncase "$*" in *"-O exit"*) exit 0 ;; esac\nfor last; do :; done\necho session >>${calls}\n[ "$last" = true ] && exit 0\n${session}\n`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${programs}:${process.env.PATH}`);
    const database = await createDatabase();
    const settings = parseWorkerSettings({
      FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
      FLEET_SECRET_KEY: 'a'.repeat(64),
    });
    await makeMissingFleetKeys(database, settings);
    const access = {
      id: calls,
      host: '192.0.2.77',
      port: 22,
      username: 'root',
      hostKey: 'ssh-ed25519 AAAAexample',
      method: 'fleet_key',
      status: 'working',
      route: { kind: 'direct' },
    } as unknown as Access;
    const other = createRemotePlace({ machineId: '2', name: 'copper', ownAddresses: new Set() }, access, {
      database,
      settings,
    });
    onTestFinished(() => {
      other.close();
      vi.unstubAllEnvs();
    });
    return { other, countSessions: () => readFileSync(calls, 'utf8').trim().split('\n').length };
  };
  const ask = (other: Place, path: string) =>
    other.ask(
      {
        type: 'http',
        url: new URL(`http://shop.example.dev:${port}${path}`),
        address: loopback,
        verifyTls: true,
        timeoutMilliseconds: 2000,
      },
      signal,
    );

  it('answers new questions while 120 others hang', async () => {
    const { other, countSessions } = await openPlace('exec sh -c "$last"');
    const hanging = Array.from({ length: 120 }, () => ask(other, '/only-headers'));
    for (let round = 0; round < 8; round += 1) {
      await wait(60);
      hanging.push(ask(other, '/only-headers'));
    }
    const startedAt = performance.now();
    expect(await ask(other, '/')).toMatchObject({ kind: 'answered', statusCode: 200 });
    expect(performance.now() - startedAt).toBeLessThan(1000);
    expect((await Promise.all(hanging)).every(({ kind }) => kind === 'failed')).toBe(true);
    // The login and one for everything else.
    expect(countSessions()).toBe(2);
  });

  it('is at fault itself when the session ends, and begins another one for the next question', async () => {
    const { other, countSessions } = await openPlace('exit 255');
    await expect(ask(other, '/')).rejects.toBeInstanceOf(PlaceProblem);
    await expect(ask(other, '/')).rejects.toBeInstanceOf(PlaceProblem);
    expect(countSessions()).toBe(3);
  });
});

describe('the machine of Fleet and another machine', () => {
  const askBoth = async (path: string): Promise<(ProbeAnswer | undefined)[]> => {
    const probe = {
      type: 'http' as const,
      url: new URL(`http://shop.example.dev:${port}${path}`),
      address: loopback,
      verifyTls: true,
      timeoutMilliseconds: 1500,
    };
    const [line] = await runScript([{ number: 1, probe }]);
    return [await central.ask(probe, signal), line && 'answer' in line ? line.answer : undefined];
  };

  it.each(['/', '/hop', '/large', '/many-headers', '/no-page', '/half'])('both take %s for an answer', async (path) => {
    const [first, second] = await askBoth(path);
    expect(first).toMatchObject({ kind: 'answered' });
    expect(second).toMatchObject({ kind: 'answered', statusCode: first && 'statusCode' in first && first.statusCode });
  });

  it.each(['/too-many-headers', '/only-headers', '/slow-headers', '/continue'])(
    'both take %s for no answer, with the same reason',
    async (path) => {
      const [first, second] = await askBoth(path);
      expect(first).toMatchObject({ kind: 'failed' });
      expect(second).toEqual(first);
    },
  );

  it('asks 120 websites that hang at the same time, and not 50 after the other', async () => {
    const probe = { address: loopback, verifyTls: true, timeoutMilliseconds: 2000 };
    const startedAt = performance.now();
    const answers = await runScript(
      Array.from({ length: 120 }, (_, number) => ({
        number: number + 1,
        probe: { ...probe, type: 'http' as const, url: new URL(`http://shop.example.dev:${port}/only-headers`) },
      })),
    );
    expect(answers.filter((line) => line && 'answer' in line && line.answer.kind === 'failed')).toHaveLength(120);
    expect(performance.now() - startedAt).toBeLessThan(4000);
  });
});

/** The outcome in the answer of a name server. */
const codes = { found: 0, missing: 3, broken: 2 };

describe('a name without an address', () => {
  let names: DatagramSocket;
  let answer: (name: string) => keyof typeof codes | 'silent';
  let asked: string[];
  let script: (command: string) => string;
  beforeEach(async () => {
    asked = [];
    names = createSocket('udp4');
    names.on('message', (packet, { address, port: from }) => {
      const labels: string[] = [];
      let at = 12;
      for (let length = packet[at] ?? 0; length > 0; length = packet[at] ?? 0) {
        labels.push(packet.toString('latin1', at + 1, at + 1 + length));
        at += length + 1;
      }
      const name = labels.join('.');
      asked.push(name);
      const outcome = answer(name);
      if (outcome === 'silent') return;
      const reply = Buffer.from(packet.subarray(0, at + 5));
      reply.writeUInt16BE(0x8180 + codes[outcome], 2);
      reply.writeUInt16BE(0, 10);
      names.send(reply, from, address);
    });
    await new Promise<void>((resolve) => names.bind(0, loopback, resolve));
    const { port: ownPort } = names.address();
    dnsServer.address = `${loopback}:${ownPort}`;
    const file = join(createTemporaryDirectory(), 'resolv.conf');
    writeFileSync(file, `# an example\nsearch example.dev\nnameserver ${loopback}\n`);
    script = (command) => command.replaceAll('/etc/resolv.conf', file).replaceAll('/53"', `/${ownPort}"`);
  });
  afterEach(() => {
    dnsServer.address = '';
    names.close();
  });

  const isWithoutIpv6 = expect.any(Boolean) as boolean;
  // A label of ten signs, because its length is the sign for a new line.
  const host = 'tencharact.nothing.invalid';
  const lookUpBoth = async () => {
    const [[line], own] = await Promise.all([
      runScript([{ number: 1, lookup: host }], script),
      central.resolve(host, signal).catch((error: unknown) => error),
    ]);
    return { line, own };
  };

  it('has none when the name server says so', async () => {
    answer = () => 'missing';
    const { line, own } = await lookUpBoth();
    expect(line).toEqual({ number: 1, lookup: 'none', isWithoutIpv6 });
    expect(own).toEqual({ addresses: [], isAnswered: true });
    expect(asked).toContain(host);
  });

  it.each(['broken', 'silent'] as const)('is at fault when only its own name servers are %s', async (outcome) => {
    answer = (name) => (name === host ? outcome : 'missing');
    const { line, own } = await lookUpBoth();
    expect(line).toEqual({ number: 1, lookup: 'broken', isWithoutIpv6 });
    expect(own).toEqual({ addresses: [], isAnswered: false });
  });

  it.each(['broken', 'silent'] as const)('says nothing when every answer is %s', async (outcome) => {
    answer = () => outcome;
    const { line, own } = await lookUpBoth();
    expect(line).toEqual({ number: 1, lookup: 'silent', isWithoutIpv6 });
    expect(own).toMatchObject({ message: 'This machine cannot look up names now' });
  });

  it('is down in the first case, and unknown in the second', async () => {
    const target = { target: `http://${host}/` };
    answer = (name) => (name === host ? 'broken' : 'missing');
    expect(await check('/', target)).toMatchObject({
      ok: false,
      error: `The name servers of ${host} give no answer`,
    });
    answer = () => 'broken';
    expect(await check('/', target)).toMatchObject({ ok: null, isExcluded: false });
    expect(faults).toEqual([]);
  });
});

it('tells a port that refuses from a fault', async () => {
  const closed = createTcpServer();
  await new Promise<void>((resolve) => closed.listen(0, loopback, resolve));
  const { port: free } = closed.address() as AddressInfo;
  await new Promise((resolve) => closed.close(resolve));
  const probe = { type: 'tcp' as const, address: loopback, port: free, timeoutMilliseconds: 1000 };
  expect(await central.ask(probe, signal)).toEqual({ kind: 'failed', reason: 'The connection was refused' });
  await expect(central.ask({ ...probe, port: 70_000 }, signal)).rejects.toThrow(RangeError);
});
