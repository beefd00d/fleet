import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  queryFirstLogs,
  queryLogs,
  quoteForLogsQl,
  VictoriaLogsError,
} from '../../src/server/integrations/victoriaLogs';
import type { LogServer } from '../../src/shared';

const readToken = 'e'.repeat(64);
const { signal } = new AbortController();
const question = {
  query: 'error',
  from: new Date('2026-12-31T00:00:00Z'),
  until: new Date('2027-01-01T00:00:00Z'),
  mostRows: 3,
  mostBytes: 1_000_000,
  signal,
};

async function startServer(answer: (response: ServerResponse, request: IncomingMessage) => unknown) {
  const server = createServer((request, response) => void answer(response, request));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { machineId: `machine-${port}`, address: '127.0.0.1', port } satisfies LogServer;
}
const lines = (...rows: object[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');
const ask = (server: LogServer, change: Partial<typeof question> = {}) =>
  queryLogs(server, readToken, { ...question, ...change });

describe('a question to a log server', () => {
  it('has the token, a time range and a limit', async () => {
    let asked: unknown;
    const server = await startServer(async (response, request) => {
      const { authorization } = request.headers;
      asked = { url: request.url, authorization, ...Object.fromEntries(new URLSearchParams(await text(request))) };
      response.end(lines({ _msg: 'first' }, { _msg: 'second' }));
    });
    expect(await ask(server)).toEqual({ rows: [{ _msg: 'first' }, { _msg: 'second' }], droppedRows: 0, isCut: false });
    expect(asked).toEqual({
      url: '/select/logsql/query',
      authorization: `Bearer ${readToken}`,
      query: 'error',
      start: '2026-12-31T00:00:00.000Z',
      end: '2027-01-01T00:00:00.000Z',
      limit: '3',
      timeout: '10000ms',
    });
  });

  it('leaves out a line that is too long, and keeps the others', async () => {
    const server = await startServer((response) => {
      response.write('{"_msg":"');
      for (let part = 0; part < 100; part += 1) response.write('x'.repeat(1000));
      response.end(`"}\n${lines({ _msg: 'after' })}`);
    });
    expect(await ask(server)).toEqual({ rows: [{ _msg: 'after' }], droppedRows: 1, isCut: false });
  });

  it('puts a line together that comes in parts, also in the middle of a letter', async () => {
    const [first, second] = [
      Buffer.from('{"_msg":"caf\u00e9"}').subarray(0, 13),
      Buffer.from('{"_msg":"caf\u00e9"}').subarray(13),
    ];
    const server = await startServer((response) => {
      response.write(first);
      setTimeout(() => response.end(second), 50);
    });
    expect((await ask(server)).rows).toEqual([{ _msg: 'caf\u00e9' }]);
  });

  it('ends at the limits, also when the server never does', async () => {
    const endless = await startServer((response) => {
      const more = () => {
        while (!response.destroyed && response.write(lines({ _msg: 'again' })));
      };
      response.on('drain', more);
      more();
    });
    expect(await ask(endless)).toMatchObject({ rows: [{}, {}, {}], isCut: true });
    const cut = await ask(endless, { mostRows: 1_000_000, mostBytes: 100_000 });
    expect(cut.isCut).toBe(true);
    expect(cut.rows.length).toBeLessThan(100_000);
  });

  it.each([
    ['a text after HTTP 200', (response: ServerResponse) => response.end(`${lines({ _msg: 'marked' })}error: marked`)],
    ['a list', (response: ServerResponse) => response.end('["marked"]\n')],
    ['a refusal', (response: ServerResponse) => response.writeHead(400).end('cannot parse marked')],
    [
      'an answer that is cut off',
      (response: ServerResponse) => {
        response.write(lines({ _msg: 'marked' }));
        setTimeout(() => response.destroy(), 20);
      },
    ],
    [
      'another address',
      (response: ServerResponse) => response.writeHead(302, { location: 'http://127.0.0.1:1/marked' }).end(),
    ],
  ])('fails with %s, and repeats nothing of it', async (_, answer) => {
    const failure: unknown = await ask(await startServer(answer)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(VictoriaLogsError);
    expect((failure as Error).cause).toBeUndefined();
    expect(`${(failure as Error).message}${(failure as Error).stack}`).not.toContain('marked');
  });
});

describe('two log servers', () => {
  const answerWith = (message: string) => startServer((response) => response.end(lines({ _msg: message })));

  it('are never added together, and the second is asked only when the first fails', async () => {
    const [first, second] = [await answerWith('first'), await answerWith('second')];
    expect(await queryFirstLogs([first, second], readToken, question)).toMatchObject({
      rows: [{ _msg: 'first' }],
      server: first,
      problems: [],
    });
    const broken = await startServer((response) => response.writeHead(502).end());
    expect(await queryFirstLogs([broken, second], readToken, question)).toMatchObject({
      rows: [{ _msg: 'second' }],
      server: second,
      problems: [{ server: broken, problem: 'The log server answered with HTTP 502' }],
    });
  });

  it('that both fail are an error, and not an empty answer', async () => {
    const refusing = await startServer((response) => response.writeHead(401).end());
    await expect(queryFirstLogs([refusing, refusing], readToken, question)).rejects.toThrow(
      'No log server answered. The first: The log server does not accept the token of Fleet',
    );
    await expect(queryFirstLogs([], readToken, question)).rejects.toThrow('There are no log servers');
  });

  it('are not asked any more when Fleet stops', async () => {
    const server = await answerWith('late');
    const stopped = AbortSignal.abort();
    await expect(queryFirstLogs([server], readToken, { ...question, signal: stopped })).rejects.toThrow(/aborted/);
  });
});

it('a text in a question stays one text', () => {
  expect(quoteForLogsQl('a" or * | delete \\ \n\u0000')).toBe('"a\\" or * | delete \\\\ \\n\\u0000"');
  expect(quoteForLogsQl('half \ud800 of a sign')).toBe('"half \ufffd of a sign"');
});
