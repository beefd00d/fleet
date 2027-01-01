import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PulseAccess } from '../src/shared';
import recorded from './recorded/pulse.json' with { type: 'json' };
import recordedTrueNas from './recorded/pulseTrueNas.json' with { type: 'json' };

export const [harborItem, atlasItem] = recorded.page.data as [PulseItem, PulseItem];
export type PulseItem = (typeof recorded.page.data)[number];
export const atlasAlert = recorded.alerts[0];

export interface PulseTrueNasAnswer {
  /** With each part that Pulse lists by itself, such as pools and disks. */
  resources: { type: string; name: string; tags?: string[] }[];
  /** Of the replications. Null while Pulse answers that question with an error. */
  runs: object[] | null;
}
export type TrueNasState = 'healthy' | 'degraded' | 'faulted';
/** What Pulse said about the same system in three states, as if it had read it just now. */
export function trueNasInPulse(state: TrueNasState, name = 'granite', readAt = new Date()): PulseTrueNasAnswer {
  const { resources, runs } = structuredClone(recordedTrueNas[state]);
  return {
    resources: resources.map((one) => ({
      ...one,
      lastSeen: readAt.toISOString(),
      ...(one.type === 'agent' && { name }),
    })),
    runs,
  };
}

const itemsPerPage = 100;
const okStatus = 200;
const createdStatus = 201;
const badRequestStatus = 400;
const badGatewayStatus = 502;
const connectionsPath = '/api/truenas/connections';
const notFoundStatus = 404;

export interface FakePulse {
  access: PulseAccess;
  items: object[];
  /** Of all its machines, each with the ID of its machine as `parentId`. */
  containers: object[];
  alerts: unknown;
  /** The TrueNAS systems that Pulse reads by itself. */
  trueNas: PulseTrueNasAnswer;
  /** False while Pulse answers nothing but errors. */
  isWorking: boolean;
  requests: string[];
  tokens: { id: string; name: string; scopes: string[] }[];
  nodes: { id: string; type: string; host: string; tokenName: string; tokenValue: string }[];
  /** Its connections to TrueNAS systems. */
  connections: PulseConnection[];
  /** Whether Pulse can log in with a connection. */
  canLogIn: (connection: PulseConnection) => boolean;
  /** IDs of connections for whose test Pulse answers with an error of its own. */
  failingTests: string[];
  stop: () => Promise<void>;
}

export interface PulseConnection {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  apiKey: string;
  fingerprint: string;
  insecureSkipVerify: boolean;
}

/** Plays the API of Pulse 6.11.1 with the answers in `tests/recorded/pulse.json`. */
export async function startFakePulse(): Promise<FakePulse> {
  const fake: FakePulse = {
    access: {
      address: '',
      agentAddress: 'https://pulse.example.ts.net',
      readToken: 'r'.repeat(64),
      setupToken: 's'.repeat(64),
    },
    items: recorded.page.data,
    containers: [],
    alerts: [],
    trueNas: { resources: [], runs: [] },
    isWorking: true,
    requests: [],
    tokens: [],
    nodes: [],
    connections: [],
    canLogIn: () => true,
    failingTests: [],
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  let created = 0;

  const answerConnections = (method: string, path: string, body: string) => {
    const [, first, second] = path.split('/');
    const sent = body ? (JSON.parse(body) as Omit<PulseConnection, 'id'>) : null;
    if (method === 'GET') {
      return { status: okStatus, body: fake.connections.map((one) => ({ ...one, apiKey: '********' })) };
    }
    const saved = fake.connections.find(({ id }) => id === first);
    if (first === 'test' || second === 'test') {
      const tested = first === 'test' && sent ? { id: '', ...sent } : saved;
      if (tested && fake.failingTests.includes(tested.id)) return { status: badGatewayStatus, body: {} };
      return tested && fake.canLogIn(tested)
        ? { status: okStatus, body: { success: true } }
        : { status: badRequestStatus, body: { code: 'truenas_connection_failed' } };
    }
    if (!sent) return { status: notFoundStatus, body: null };
    if (method === 'PUT' && saved) {
      Object.assign(saved, sent);
      return { status: okStatus, body: { ...saved, apiKey: '********' } };
    }
    const added = { id: `truenas-${fake.connections.length + 1}`, ...sent };
    fake.connections.push(added);
    return { status: createdStatus, body: { ...added, apiKey: '********' } };
  };

  const answerSetup = (method: string, path: string, body: string) => {
    if (path === '/api/security/tokens') {
      if (method === 'GET') return { status: okStatus, body: { tokens: fake.tokens } };
      created += 1;
      const record = { id: `token-${created}`, ...(JSON.parse(body) as { name: string; scopes: string[] }) };
      fake.tokens.push(record);
      return { status: okStatus, body: { token: String(created).repeat(64), record } };
    }
    if (path === '/api/config/nodes') {
      if (method === 'GET')
        return { status: okStatus, body: fake.nodes.map((node) => ({ ...node, tokenValue: undefined })) };
      fake.nodes.push({
        id: `pve-${fake.nodes.length}`,
        ...(JSON.parse(body) as Omit<FakePulse['nodes'][number], 'id'>),
      });
      return { status: createdStatus, body: { status: 'success' } };
    }
    if (path.startsWith(connectionsPath)) return answerConnections(method, path.slice(connectionsPath.length), body);
    const id = path.split('/').at(-1);
    const token = fake.tokens.findIndex((one) => one.id === id);
    const node = fake.nodes.find((one) => one.id === id);
    if (method === 'DELETE' && token >= 0) fake.tokens.splice(token, 1);
    else if (method === 'PUT' && node) Object.assign(node, JSON.parse(body));
    else return { status: notFoundStatus, body: null };
    return { status: okStatus, body: {} };
  };

  const answer = (method: string, address: URL, token: string | undefined, body: string) => {
    const { pathname, searchParams } = address;
    if (!fake.isWorking) return { status: 500, body: null };
    if (token === fake.access.readToken) {
      if (pathname === '/api/alerts/active') return { status: okStatus, body: fake.alerts };
      if (pathname === '/api/recovery/points') {
        const { runs } = fake.trueNas;
        return runs ? { status: okStatus, body: { data: runs } } : { status: 500, body: null };
      }
      if (pathname !== '/api/resources') return recorded.missingScope;
      const page = Number(searchParams.get('page') ?? 1);
      const types = searchParams.get('type')?.split(',') ?? [];
      const tag = searchParams.get('tags');
      const parts = fake.trueNas.resources.filter(
        ({ type, tags }) => types.includes(type) && (tag === null || tags?.includes(tag)),
      );
      const listed = types.includes('app-container') ? fake.containers : fake.items;
      const found = searchParams.get('source') === 'truenas' ? parts : [...listed, ...parts];
      const data = found.slice((page - 1) * itemsPerPage, page * itemsPerPage);
      return { status: okStatus, body: { data, meta: { totalPages: Math.ceil(found.length / itemsPerPage) } } };
    }
    if (token !== fake.access.setupToken) return { status: recorded.wrongToken.status, body: null };
    const isReading = pathname === '/api/resources' || pathname === '/api/alerts/active';
    return isReading ? recorded.missingScope : answerSetup(method, pathname, body);
  };

  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on('end', () => {
      const { method = 'GET', url = '/' } = request;
      fake.requests.push(`${method} ${url}`);
      const token = request.headers['x-api-token'];
      const result = answer(
        method,
        new URL(url, 'http://127.0.0.1'),
        typeof token === 'string' ? token : undefined,
        body,
      );
      response.writeHead(result.status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(result.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.access.address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}
