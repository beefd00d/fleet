import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import recorded from './recorded/tailscale.json' with { type: 'json' };

export const exampleClient = { clientId: 'kExample1CNTRL', clientSecret: 'tskey-client-kExample1CNTRL-abcdefgh' };
export const exampleAuthKey = recorded.key.key;

export interface FakeTailscale {
  address: string;
  /** What the client may do. */
  hasKeysScope: boolean;
  hasServerTag: boolean;
  hasDevicesScope: boolean;
  canDeleteKeys: boolean;
  /** The bodies with which keys were asked for. */
  created: unknown[];
  /** The keys that exist now. */
  keys: string[];
  stop: () => Promise<void>;
}

/** Plays the API of Tailscale with the answers in `tests/recorded/tailscale.json`. */
export async function startFakeTailscale(): Promise<FakeTailscale> {
  const fake: FakeTailscale = {
    address: '',
    hasKeysScope: true,
    hasServerTag: true,
    hasDevicesScope: true,
    canDeleteKeys: true,
    created: [],
    keys: [],
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  const good = (body: unknown) => ({ status: 200, body });
  const answer = (request: string, token: string | undefined, body: string) => {
    if (request === 'POST /oauth/token') {
      const sent = new URLSearchParams(body);
      const isKnown =
        sent.get('client_id') === exampleClient.clientId && sent.get('client_secret') === exampleClient.clientSecret;
      return isKnown ? good(recorded.token) : recorded.wrongSecret;
    }
    if (token !== `Bearer ${recorded.token.access_token}`) return recorded.wrongSecret;
    if (request === 'GET /tailnet/-/devices')
      return fake.hasDevicesScope ? good(recorded.devices) : recorded.missingScope;
    if (!fake.hasKeysScope) return recorded.missingScope;
    if (request === 'POST /tailnet/-/keys') {
      if (!fake.hasServerTag) return recorded.wrongTag;
      fake.created.push(JSON.parse(body));
      fake.keys.push(recorded.key.id);
      return good(recorded.key);
    }
    const index = fake.keys.findIndex((id) => request === `DELETE /tailnet/-/keys/${id}`);
    if (index < 0 || !fake.canDeleteKeys) return recorded.missingScope;
    fake.keys.splice(index, 1);
    return good(null);
  };
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on('end', () => {
      const result = answer(`${request.method} ${request.url}`, request.headers.authorization, body);
      response.writeHead(result.status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(result.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}
