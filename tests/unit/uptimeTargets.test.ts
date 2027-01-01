import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findAddressProblem } from '../../src/server/uptime/targetAddress';
import { monitorCheckSchema, readCheckedAddress, type MonitorCheck } from '../../src/shared';
import {
  batchCommand,
  readAnswerLine,
  writeBatchInput,
  type AnswerLine,
  type Question,
} from '../../src/worker/uptime/batchScript';

const website = {
  type: 'http',
  target: 'https://shop.example.dev/health',
  port: null,
  addressFamily: 'both',
  expect: 'up',
  expectedStatus: ['200-299'],
  followRedirects: true,
  verifyTls: true,
  reach: 'internet',
  timeoutSeconds: 10,
  placeIds: [],
} as const;
const check = (values: Partial<Record<keyof MonitorCheck, unknown>>) =>
  monitorCheckSchema.safeParse({ ...website, ...values });

describe('a target', () => {
  it.each([
    ['https://shop.example.dev/health', 'https://shop.example.dev/health'],
    ['shop.example.dev', 'https://shop.example.dev/'],
    ['HTTP://Shop.Example.dev.:8080/a?b=c&d=%20#top', 'http://shop.example.dev:8080/a?b=c&d=%20'],
    ['https://[2001:db8::1]:8443/', 'https://[2001:db8::1]:8443/'],
  ])('%s is saved as %s', (text, target) => {
    expect(check({ target: text }).data?.target).toBe(target);
  });

  it.each([
    'https://shop.example.dev/"\nurl = "file:///etc/passwd',
    'https://shop.example.dev/"',
    "https://shop.example.dev/'",
    'https://shop.example.dev/\\n',
    'https://shop.example.dev/`id`',
    'https://shop.example.dev/a b',
    'https://shop.example.dev/\u0000',
    'https://user:word@shop.example.dev/',
    'file:///etc/passwd',
    'gopher://shop.example.dev/',
    'javascript:alert(1)',
    'https://localhost/',
    'https://a.localhost/',
    'https://$(id).example.dev/',
    'https://shop.example.dev:0/',
    'https://',
    'https://intranet/',
    `https://shop.example.dev/${'x'.repeat(1000)}`,
  ])('%j is refused', (target) => {
    expect(check({ target }).success).toBe(false);
  });

  it('takes numbers that mean an address as that address', () => {
    // So that the look at the address sees what the connection would use.
    expect(check({ target: 'http://2130706433/' }).data?.target).toBe('http://127.0.0.1/');
    expect(check({ target: 'http://0x7f.1/' }).data?.target).toBe('http://127.0.0.1/');
    expect(check({ type: 'ping', target: '2130706433' }).success).toBe(false);
    expect(check({ type: 'ping', target: 'a.0x7f' }).success).toBe(false);
  });

  it.each([
    '-c1',
    '$(id)',
    'a;id',
    'a|id',
    '../etc',
    'a b',
    '-oProxyCommand=id',
    'x.example.dev:22',
    '127.1',
    '::1%eth0',
  ])('%j is refused for a port and a ping', (target) => {
    expect(check({ type: 'tcp', port: 22, target }).success).toBe(false);
    expect(check({ type: 'ping', target }).success).toBe(false);
  });

  it('fixes the family of an address, and needs what its type needs', () => {
    expect(check({ type: 'ping', target: '192.0.2.1' }).data).toMatchObject({
      addressFamily: 'ipv4',
      expectedStatus: [],
    });
    expect(check({ type: 'tcp', port: 1, target: '[2001:db8::1]' }).data).toMatchObject({ addressFamily: 'ipv6' });
    expect(check({ type: 'tcp', target: 'a.example.dev' }).success).toBe(false);
    expect(check({ expect: 'closed' }).success).toBe(false);
    expect(check({ expectedStatus: [] }).success).toBe(false);
    for (const code of ['99', '600', '300-200', '200-', '2xx', ' 200']) {
      expect(check({ expectedStatus: [code] }).success).toBe(false);
    }
    expect(check({ timeoutSeconds: 11 }).success).toBe(false);
  });

  it('is refused also as the next address of a redirect', () => {
    for (const text of ['file:///etc/passwd', 'https://a:b@example.dev/', 'https://example.dev/"\nx']) {
      expect(readCheckedAddress(text)).toBeNull();
    }
    expect(readCheckedAddress('https://example.dev/a"b|c')?.href).toBe('https://example.dev/a%22b%7Cc');
  });
});

describe('an address', () => {
  it.each([
    '127.0.0.1',
    '0.0.0.0',
    '169.254.169.254',
    '224.0.0.1',
    '::1',
    '::',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::127.0.0.1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b:1::1',
    '2002:7f00:1::',
    '2001:0:1::1',
    '100.100.100.200',
    '100.100.100.100',
    'fd7a:115c:a1e0::53',
    '192.0.0.192',
    '168.63.129.16',
  ])('%s is never asked', (address) => {
    expect(findAddressProblem(address, 'internet')).not.toBeNull();
    expect(findAddressProblem(address, 'tailnet')).not.toBeNull();
  });

  it.each(['10.0.0.5', '172.17.0.1', '172.18.0.2', '192.168.1.1', 'fd00:ec2::254', 'fc00::1'])(
    '%s in a private network is never asked',
    (address) => {
      expect(findAddressProblem(address, 'internet')).not.toBeNull();
      expect(findAddressProblem(address, 'tailnet')).not.toBeNull();
    },
  );

  it('belongs to one reach', () => {
    expect(findAddressProblem('192.0.2.10', 'internet')).toBeNull();
    expect(findAddressProblem('2001:db8::1', 'internet')).toBeNull();
    expect(findAddressProblem('192.0.2.10', 'tailnet')).not.toBeNull();
    expect(findAddressProblem('100.64.0.5', 'tailnet')).toBeNull();
    expect(findAddressProblem('fd7a:115c:a1e0::5', 'tailnet')).toBeNull();
    expect(findAddressProblem('100.64.0.5', 'internet')).not.toBeNull();
  });
});

const webProbe = (target: string, address = '127.0.0.1') => ({
  probe: { type: 'http' as const, url: new URL(target), address, verifyTls: true, timeoutMilliseconds: 2000 },
});

describe('the script for another machine', () => {
  let server: Server;
  let port: number;
  const seen: string[] = [];
  beforeAll(async () => {
    server = createServer((request, response) => {
      seen.push(`${request.headers.host} ${request.url}`);
      if (request.url === '/away') response.writeHead(302, { location: 'http://127.0.0.1:1/"x' }).end();
      else if (request.url === '/silent') return;
      else if (request.url === '/large') response.writeHead(200).end('x'.repeat(3_000_000));
      else response.writeHead(request.url === '/broken' ? 500 : 200).end('page text');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    ({ port } = server.address() as AddressInfo);
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  const run = async (questions: readonly Question[], environment: Record<string, string> = {}) => {
    const child = spawn('sh', ['-c', batchCommand], { env: { PATH: process.env.PATH, ...environment } });
    let output = '';
    child.stdout.on('data', (part: Buffer) => (output += part.toString()));
    child.stdin.end(writeBatchInput(questions));
    await new Promise((resolve) => child.once('close', resolve));
    const lines = output.trim().split('\n');
    const read = lines.map(readAnswerLine);
    return { lines, answers: read.filter((line): line is AnswerLine => line !== undefined) };
  };

  it('asks websites at the address that was looked at, and says each answer', async () => {
    const { lines, answers } = await run([
      { number: 1, ...webProbe(`http://shop.example.dev:${port}/`) },
      { number: 2, ...webProbe(`http://shop.example.dev:${port}/broken?a=1&b={x}`.replace('{x}', '2')) },
      { number: 3, ...webProbe(`http://shop.example.dev:${port}/away`) },
      { number: 4, ...webProbe(`http://shop.example.dev:${port}/silent`) },
      { number: 5, ...webProbe('http://shop.example.dev:1/') },
      { number: 6, ...webProbe(`http://shop.example.dev:${port}/large`) },
    ]);
    const answerOf = (number: number) => answers.find((line) => line.number === number);
    expect(answerOf(1)).toMatchObject({ answer: { kind: 'answered', statusCode: 200, redirectTo: null } });
    expect(answerOf(3)).toMatchObject({ answer: { statusCode: 302 } });
    expect(answerOf(4)).toMatchObject({ answer: { kind: 'failed', reason: 'No response in time' } });
    expect(answerOf(5)).toMatchObject({ answer: { kind: 'failed' } });
    expect(answerOf(6)).toMatchObject({ answer: { statusCode: 200 } });
    expect(seen).toContain(`shop.example.dev:${port} /`);
    expect(lines.join('\n')).not.toContain('page text');
  });

  it('tries ports, and finds addresses with the way to them', async () => {
    const { answers } = await run([
      { number: 1, probe: { type: 'tcp', address: '127.0.0.1', port, timeoutMilliseconds: 2000 } },
      { number: 2, probe: { type: 'tcp', address: '127.0.0.1', port: 1, timeoutMilliseconds: 2000 } },
      { number: 3, lookup: '127.0.0.1' },
    ]);
    expect(answers).toContainEqual({
      number: 1,
      answer: { kind: 'answered', responseMs: expect.any(Number) as number },
    });
    expect(answers).toContainEqual({ number: 2, answer: { kind: 'failed', reason: 'The connection was refused' } });
    expect(answers).toContainEqual({ number: 3, address: { address: '127.0.0.1', family: 'ipv4', route: 'own' } });
    expect(answers).toContainEqual({
      number: 3,
      lookup: {
        unanswered: [],
        canLookUpOthers: true,
        isWithoutIpv6: expect.any(Boolean) as boolean,
        hasHiddenIpv6: false,
      },
    });
  });

  it('refuses to send anything that a shell or curl could take for more than a target', () => {
    const hostile = ['a b', 'a\nT 9 192.0.2.1 22 5', '"', '$(id)\n', 'a`id`', "a'b", 'a\\b', 'a;b "'];
    for (const text of hostile) {
      expect(() => writeBatchInput([{ number: 1, lookup: text }])).toThrow();
      expect(() =>
        writeBatchInput([{ number: 1, probe: { type: 'ping', address: text, timeoutMilliseconds: 1 } }]),
      ).toThrow();
    }
  });

  it.each([
    'A 1 usable 1.2.3.4; id',
    'A 1 usable example.dev',
    'H 1 abc 0.1 0 ',
    'H 1',
    'T 1 open x',
    'T 1 constructor 5',
    'X 1 open 1',
    '',
    'welcome to this machine',
  ])('takes no answer from %j', (line) => {
    expect(readAnswerLine(line)).toBeUndefined();
  });
});
