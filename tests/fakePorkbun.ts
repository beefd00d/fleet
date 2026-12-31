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
  prio?: string | null;
  notes?: string;
}

export interface FakePorkbun {
  address: string;
  /** What is at Porkbun. A test changes it to play somebody who works on Porkbun's website. */
  records: FakeRecord[];
  /** What the key can see. A record belongs to the domain that its name ends with. */
  domains: { name: string; apiAccess: number }[];
  /** How many of the next requests are refused because there were too many. */
  refusals: number;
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
  /** Called before the records of a domain are read. */
  beforeRetrieve: () => void;
  /** Requests for a change are lost on their way, or refused. */
  changesAre: 'made' | 'lost' | 'refused';
  stop: () => Promise<void>;
}

const firstId = 100_000_001;

/** Plays Porkbun, for the domain example.dev unless a test adds others, with the answers in `tests/recorded/porkbun.json`. */
export async function startFakePorkbun(): Promise<FakePorkbun> {
  let nextId = firstId;
  const fake: FakePorkbun = {
    address: '',
    records: [],
    domains: [{ name: 'example.dev', apiAccess: 1 }],
    refusals: 0,
    changes: [],
    preflight: recorded.preflight,
    warnings: [],
    delayMilliseconds: 0,
    beforeAnswer: () => undefined,
    beforeRetrieve: () => undefined,
    changesAre: 'made',
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };

  const change = (
    action: string,
    { domain, id }: { domain: string; id: string | undefined },
    body: Partial<Record<'name' | 'type' | 'content' | 'notes', string> & Record<'ttl' | 'prio', number>>,
  ) => {
    fake.changes.push(`dns/${action}`);
    if (fake.changesAre === 'refused') return recorded.duplicate;
    const name = body.name ? `${body.name}.${domain}` : domain;
    const numbers = {
      ...(body.ttl !== undefined && { ttl: String(body.ttl) }),
      ...(body.prio !== undefined && { prio: String(body.prio) }),
    };
    if (action === 'create') {
      const { type = '', content = '', notes = '' } = body;
      if (fake.records.some((record) => record.name === name && record.type === type && record.content === content)) {
        return recorded.duplicate;
      }
      const created = { id: String(nextId++), name, type, content, notes, ttl: '600', prio: '0', ...numbers };
      fake.records.push(created);
      return { ...recorded.created, id: Number(created.id), warnings: fake.warnings };
    }
    const index = fake.records.findIndex((record) => record.id === id);
    const present = fake.records[index];
    if (!present) return recorded.wrongRecord;
    if (action === 'delete') fake.records.splice(index, 1);
    else {
      const { type = present.type, content = present.content, notes = present.notes ?? '' } = body;
      Object.assign(present, { type, content, notes, ...numbers, name });
    }
    return { ...recorded.changed, warnings: fake.warnings };
  };

  const answer = (address: string, body: string) => {
    const [subject, action, domain, id] = address.split('?')[0]?.slice(1).split('/') ?? [];
    if (subject === 'ping') return recorded.ping;
    if (subject === 'domain') {
      const [example] = recorded.listAll.domains;
      const domains = fake.domains.map(({ name, apiAccess }) => ({ ...example, domain: name, apiAccess }));
      return { ...recorded.listAll, domains };
    }
    if (domain === undefined || !fake.domains.some(({ name }) => name === domain)) return recorded.wrongDomain;
    if (action === 'preflight') return fake.preflight;
    if (action === 'retrieve') {
      fake.beforeRetrieve();
      const isInDomain = ({ name }: FakeRecord) => name === domain || name.endsWith(`.${domain}`);
      return { ...recorded.retrieve, records: fake.records.filter(isInDomain) };
    }
    return change(action ?? '', { domain, id }, JSON.parse(body) as Parameters<typeof change>[2]);
  };

  const answersByKey = new Map<string, ReturnType<typeof answer>>();
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on('end', () => {
      if (fake.refusals > 0) {
        fake.refusals -= 1;
        response.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
        response.end(JSON.stringify({ status: 'ERROR', code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests' }));
        return;
      }
      if (request.method === 'POST' && fake.changesAre === 'lost') {
        request.socket.destroy();
        return;
      }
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
