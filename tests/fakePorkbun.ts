import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import recorded from './recorded/porkbun.json' with { type: 'json' };

export const exampleKeys = { apiKey: 'pk1_example', secretKey: 'sk1_example' };

interface FakeRecord {
  id: string;
  name: string;
  type: string;
  content: string;
  ttl: string;
  notes?: string;
}

export interface FakePorkbun {
  address: string;
  /** What is at Porkbun. A test changes it to play somebody who works on Porkbun's website. */
  records: FakeRecord[];
  /** Changes that were asked for, such as `dns/create`. */
  changes: string[];
  /** What Porkbun says about the domain. */
  preflight: typeof recorded.preflight;
  /** Sentences that come with every change. */
  warnings: string[];
  /** How long every answer takes. */
  delayMilliseconds: number;
  /** Called after a change was made and before its answer is sent. Throw to lose the answer. */
  beforeAnswer: () => void;
  stop: () => Promise<void>;
}

const firstId = 100_000_001;

/** Plays Porkbun for the domain example.dev, with the answers in `tests/recorded/porkbun.json`. */
export async function startFakePorkbun(): Promise<FakePorkbun> {
  let nextId = firstId;
  const fake: FakePorkbun = {
    address: '',
    records: [],
    changes: [],
    preflight: recorded.preflight,
    warnings: [],
    delayMilliseconds: 0,
    beforeAnswer: () => undefined,
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };

  const change = (
    action: string,
    id: string | undefined,
    body: Partial<Record<'name' | 'type' | 'content' | 'notes', string>>,
  ) => {
    fake.changes.push(`dns/${action}`);
    const name = `${body.name ?? ''}.example.dev`;
    if (action === 'create') {
      const { type = '', content = '', notes = '' } = body;
      if (fake.records.some((record) => record.name === name && record.type === type && record.content === content)) {
        return recorded.duplicate;
      }
      const created = { id: String(nextId++), name, type, content, notes, ttl: '600' };
      fake.records.push(created);
      return { ...recorded.created, id: Number(created.id), warnings: fake.warnings };
    }
    const index = fake.records.findIndex((record) => record.id === id);
    const present = fake.records[index];
    if (!present) return recorded.wrongRecord;
    if (action === 'delete') fake.records.splice(index, 1);
    else fake.records[index] = { ...present, ...body, name };
    return { ...recorded.changed, warnings: fake.warnings };
  };

  const answer = (address: string, body: string) => {
    const [subject, action, domain, id] = address.split('?')[0]?.slice(1).split('/') ?? [];
    if (subject === 'ping') return recorded.ping;
    if (subject === 'domain') return recorded.listAll;
    if (domain !== 'example.dev') return recorded.wrongDomain;
    if (action === 'preflight') return fake.preflight;
    if (action === 'retrieve') return { ...recorded.retrieve, records: fake.records };
    return change(action ?? '', id, JSON.parse(body) as Record<string, string>);
  };

  const answersByKey = new Map<string, ReturnType<typeof answer>>();
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on('end', () => {
      const isKnown =
        request.headers['x-api-key'] === exampleKeys.apiKey &&
        request.headers['x-secret-api-key'] === exampleKeys.secretKey;
      const key = request.headers['idempotency-key']?.toString();
      const earlier = key === undefined ? undefined : answersByKey.get(key);
      const content = isKnown ? (earlier ?? answer(request.url ?? '', body)) : recorded.wrongKeys;
      if (key !== undefined) answersByKey.set(key, content);
      try {
        if (request.method === 'POST') fake.beforeAnswer();
      } catch {
        request.socket.destroy();
        return;
      }
      setTimeout(() => {
        response.writeHead(content.status === 'ERROR' ? 400 : 200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(content));
      }, fake.delayMilliseconds);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}
