import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import recorded from './recorded/iplocate.json' with { type: 'json' };

export const exampleIplocateKey = 'example-iplocate-key-0123456789';

/** Addresses of public DNS servers, because those for documentation are never sent. */
export const askedAddresses = { google: '8.8.8.8', cloudflare: '1.1.1.1', cloudflareIpv6: '2606:4700:4700::1111' };

export interface FakeIplocate {
  address: string;
  /** What it knows, by address. */
  places: Record<string, unknown>;
  /** The addresses that it was asked about. */
  asked: string[];
  /** How the next requests end, whatever the key and the address. `silent` never answers, and `cut` breaks off. */
  failure: 'key' | 'limit' | 'error' | 'silent' | 'cut' | 'nonsense' | 'redirect' | null;
  /** Called before an answer is sent. */
  beforeAnswer: () => void;
  stop: () => Promise<void>;
}

/** Plays iplocate.io with the answers in `tests/recorded/iplocate.json`. */
export async function startFakeIplocate(): Promise<FakeIplocate> {
  const fake: FakeIplocate = {
    address: '',
    places: {
      [askedAddresses.google]: recorded.google,
      [askedAddresses.cloudflare]: recorded.withoutHosting,
      [askedAddresses.cloudflareIpv6]: recorded.cloudflareIpv6,
    },
    asked: [],
    failure: null,
    beforeAnswer: () => undefined,
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  const answer = (address: string, key: unknown): { status: number; body: unknown } => {
    if (fake.failure === 'limit') return recorded.limitReached;
    if (fake.failure === 'error') return { status: 500, body: { error: 'Internal error' } };
    if (fake.failure === 'key' || key !== exampleIplocateKey) return recorded.wrongKey;
    const place = fake.places[address];
    return place === undefined ? recorded.notFound : { status: 200, body: place };
  };
  const server = createServer((request, response) => {
    const address = (request.url ?? '').replace('/api/lookup/', '');
    fake.asked.push(address);
    fake.beforeAnswer();
    if (fake.failure === 'silent') return;
    if (fake.failure === 'cut') {
      response.writeHead(200, { 'Content-Length': '1000' });
      response.write('{"country_code":', () => response.destroy());
      return;
    }
    if (fake.failure === 'nonsense') {
      response.end('<html>Just a moment...</html>');
      return;
    }
    if (fake.failure === 'redirect') {
      response.writeHead(302, { Location: `${fake.address}/lookup/elsewhere` }).end();
      return;
    }
    const { status, body } = answer(address, request.headers['x-api-key']);
    response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  return fake;
}
