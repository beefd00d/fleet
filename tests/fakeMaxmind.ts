import { createHash } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import type { GeoLiteEdition } from '../src/server/integrations/geoLite';
import { buildLocationDatabase, recordedPlaces } from './locationDatabase';

export const exampleMaxmindKeys = { accountId: '100200', licenseKey: 'example_license_key_0123456789' };

/** Public DNS servers, because GeoLite2 has no place for the addresses of documentation. */
const google = '8.8.8.8';
const cloudflare = '1.1.1.1';

/** A small made-up database in the form of GeoLite2. No part of a real one may be in this repository. */
export const buildGeoLite = (edition: GeoLiteEdition, builtAt = new Date()): Buffer =>
  edition === 'GeoLite2-City'
    ? buildLocationDatabase(
        [
          [google, recordedPlaces.frankfurt],
          [cloudflare, recordedPlaces.toronto],
        ],
        edition,
        builtAt,
      )
    : buildLocationDatabase(
        [
          [google, { autonomous_system_number: 64500, autonomous_system_organization: 'Example Network' }],
          [cloudflare, { autonomous_system_number: 64501 }],
        ],
        edition,
        builtAt,
      );

const blockBytes = 512;

/** An archive as MaxMind sends it: a folder with the licence and the database. */
export function buildArchive(files: Record<string, Buffer>): Buffer {
  const entries = Object.entries(files).flatMap(([name, content]) => {
    const header = Buffer.alloc(blockBytes);
    header.write(name, 0);
    if (name.startsWith('PaxHeader/')) header.write('x', 156);
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124);
    return [header, content, Buffer.alloc((blockBytes - (content.length % blockBytes)) % blockBytes)];
  });
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(2 * blockBytes)]));
}

export interface FakeMaxmind {
  address: string;
  databases: Record<GeoLiteEdition, Buffer>;
  builtAt: Date;
  /** What was asked, such as `metadata GeoLite2-City` and `download GeoLite2-City`. */
  asked: string[];
  /** What the storage, which belongs to another company, got as a login. */
  storageLogins: (string | undefined)[];
  /** How the next requests end. The last three are only about downloads. */
  failure: 'keys' | 'forbidden' | 'limit' | 'error' | 'nonsense' | 'silent' | 'checksum' | 'cut' | 'archive' | null;
  /** Called before the storage sends a database. */
  beforeDownload: () => void;
  stop: () => Promise<void>;
}

const statuses = { keys: 401, forbidden: 403, limit: 429, error: 500 } as const;

async function listen(answer: RequestListener): Promise<{ server: Server; address: string }> {
  const server = createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, address: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** Plays the download service of MaxMind, and the storage to which it redirects. */
export async function startFakeMaxmind(): Promise<FakeMaxmind> {
  const builtAt = new Date(Math.floor(Date.now() / 1000) * 1000);
  const storage = await listen((request, response) => {
    fake.storageLogins.push(request.headers.authorization);
    fake.beforeDownload();
    const edition = (request.url ?? '').slice(1) as GeoLiteEdition;
    const files =
      fake.failure === 'archive'
        ? { [`${edition}_20270101/LICENSE.txt`]: Buffer.from('Example') }
        : {
            [`${edition}_20270101/LICENSE.txt`]: Buffer.from('Example'),
            // Not a file, in spite of its name.
            [`PaxHeader/${edition}.mmdb`]: Buffer.from('20 path=example\n'),
            [`${edition}_20270101/${edition}.mmdb`]: fake.databases[edition],
          };
    const archive = buildArchive(files);
    if (fake.failure === 'cut') {
      response.writeHead(200, { 'Content-Length': archive.length });
      response.write(archive.subarray(0, 100), () => response.destroy());
      return;
    }
    response.end(archive);
  });
  const service = await listen((request, response) => {
    const url = new URL(request.url ?? '', 'http://example.dev');
    const isMetadata = url.pathname === '/geoip/updates/metadata';
    const edition = (isMetadata ? url.searchParams.get('edition_id') : url.pathname.split('/')[3]) as GeoLiteEdition;
    fake.asked.push(`${isMetadata ? 'metadata' : 'download'} ${edition}`);
    const login = `Basic ${Buffer.from(Object.values(exampleMaxmindKeys).join(':')).toString('base64')}`;
    const { failure } = fake;
    if (failure === 'silent') return;
    if (failure !== null && failure in statuses) {
      response.writeHead(statuses[failure as keyof typeof statuses]).end('{"error":"Example"}');
      return;
    }
    if (request.headers.authorization !== login) {
      response.writeHead(statuses.keys).end('Invalid license key');
      return;
    }
    if (!isMetadata) {
      response.writeHead(302, { Location: `${storage.address}/${edition}` }).end();
      return;
    }
    const content = failure === 'checksum' ? 'something else' : fake.databases[edition];
    const newest = {
      edition_id: edition,
      md5: createHash('md5').update(content).digest('hex'),
      date: fake.builtAt.toISOString().slice(0, 10),
      build_epoch: fake.builtAt.getTime() / 1000,
    };
    response.end(failure === 'nonsense' ? '<html></html>' : JSON.stringify({ databases: [newest] }));
  });
  const fake: FakeMaxmind = {
    address: service.address,
    databases: {
      'GeoLite2-City': buildGeoLite('GeoLite2-City', builtAt),
      'GeoLite2-ASN': buildGeoLite('GeoLite2-ASN', builtAt),
    },
    builtAt,
    asked: [],
    storageLogins: [],
    failure: null,
    beforeDownload: () => undefined,
    stop: async () => {
      for (const { server } of [service, storage]) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    },
  };
  return fake;
}
