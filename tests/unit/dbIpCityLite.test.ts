import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  downloadLocationDatabase,
  locationDatabaseFileIn,
  lookUpAddress,
} from '../../src/server/integrations/dbIpCityLite';
import type { Database } from '../../src/server/database/connection';
import { parseWorkerSettings } from '../../src/server/settings';
import { fetchMissingLocationDatabase } from '../../src/worker/locationDatabase';
import { refreshLocationDatabase } from '../../src/worker/tasks/refreshLocationDatabase';
import { buildLocationDatabase, recordedPlaces } from '../locationDatabase';
import { createDatabase, createTemporaryDirectory } from '../testDatabase';

const address = '192.0.2.10';
const content = buildLocationDatabase([
  [address, recordedPlaces.newYork],
  ['192.0.2.11', recordedPlaces.toronto],
  ['192.0.2.12', recordedPlaces.withoutCity],
  ['192.0.2.13', { country: { iso_code: 'ZZ' } }],
  ['192.0.2.14', { country: { iso_code: 5 } }],
]);

let directory: string;
let databaseFile: string;
beforeEach(() => {
  directory = createTemporaryDirectory();
  databaseFile = locationDatabaseFileIn(directory);
});

describe('the lookup of an address', () => {
  it('reads recorded answers', () => {
    writeFileSync(databaseFile, content);
    expect(lookUpAddress(databaseFile, address)).toEqual({ country: 'US', region: 'New York', city: 'New York' });
    expect(lookUpAddress(databaseFile, '192.0.2.11')).toMatchObject({ city: 'Toronto' });
    expect(lookUpAddress(databaseFile, '192.0.2.12')).toEqual({ country: 'HM', region: null, city: null });
  });

  it('finds nothing for an address that is not in it or in no country', () => {
    writeFileSync(databaseFile, content);
    for (const unknown of ['198.51.100.1', '2001:db8::1', '192.0.2.13']) {
      expect(lookUpAddress(databaseFile, unknown)).toBeNull();
    }
  });

  it('fails for an answer in another form, a damaged file, another database and a missing file', async () => {
    writeFileSync(databaseFile, content);
    expect(() => lookUpAddress(databaseFile, '192.0.2.14')).toThrow(/iso_code/);
    writeFileSync(databaseFile, content.subarray(0, content.lastIndexOf('MaxMind.com') + 'MaxMind.com'.length));
    expect(() => lookUpAddress(databaseFile, address)).toThrow('is damaged');
    writeFileSync(databaseFile, 'not a database');
    expect(() => lookUpAddress(databaseFile, address)).toThrow();
    writeFileSync(databaseFile, buildLocationDatabase([], 'DBIP-ASN-Lite'));
    expect(() => lookUpAddress(databaseFile, address)).toThrow(/DBIP-ASN-Lite/);
    expect(() => lookUpAddress(join(directory, 'missing'), address)).toThrow(/ENOENT/);
  });
});

it('reads only a small part of the file', () => {
  const metadataStart = content.lastIndexOf('MaxMind.com') - 3;
  const unused = Buffer.alloc(20_000_000);
  writeFileSync(
    databaseFile,
    Buffer.concat([content.subarray(0, metadataStart), unused, content.subarray(metadataStart)]),
  );
  const allocations = vi.spyOn(Buffer, 'alloc');
  onTestFinished(() => allocations.mockRestore());
  expect(lookUpAddress(databaseFile, address)).toMatchObject({ city: 'New York' });
  expect(allocations.mock.calls.reduce((sum, [size]) => sum + size, 0)).toBeLessThan(200_000);
});

describe('the download of the database', () => {
  async function serve(answer: RequestListener) {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url ?? '');
      answer(request, response);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    onTestFinished(() => {
      server.closeAllConnections();
      server.close();
    });
    const { port } = server.address() as AddressInfo;
    return { requests, address: `http://127.0.0.1:${port}/city-{month}.mmdb.gz` };
  }
  const { signal } = new AbortController();
  const now = new Date('2027-01-01T00:30:00Z');
  const oldContent = 'the database of last month';

  const expectOldFile = () => {
    expect(readFileSync(databaseFile, 'utf8')).toBe(oldContent);
    expect(existsSync(`${databaseFile}.new`)).toBe(false);
  };

  it('replaces the old file', async () => {
    writeFileSync(databaseFile, oldContent);
    const source = await serve((_, response) => response.end(gzipSync(content)));
    await downloadLocationDatabase({ address: source.address, databaseFile, signal, now });
    expect(source.requests).toEqual(['/city-2027-01.mmdb.gz']);
    expect(lookUpAddress(databaseFile, address)).toMatchObject({ city: 'New York' });
    expect(existsSync(`${databaseFile}.new`)).toBe(false);
  });

  it('takes the month before when the new one is not there yet', async () => {
    const source = await serve((request, response) => {
      const isThere = request.url?.includes('2026-12');
      response.writeHead(isThere ? 200 : 404).end(isThere ? gzipSync(content) : undefined);
    });
    await downloadLocationDatabase({ address: source.address, databaseFile, signal, now });
    expect(source.requests).toEqual(['/city-2027-01.mmdb.gz', '/city-2026-12.mmdb.gz']);
    expect(existsSync(databaseFile)).toBe(true);
  });

  it.each<[string, RequestListener]>([
    ['an error', (_, response) => response.writeHead(503).end()],
    ['a page instead of the file', (_, response) => response.end('<html></html>')],
    ['a file that is no database', (_, response) => response.end(gzipSync('text'))],
    ['a file that is cut off', (_, response) => response.end(gzipSync(content).subarray(0, 200))],
  ])('keeps the old file after %s', async (_case, answer) => {
    writeFileSync(databaseFile, oldContent);
    const source = await serve(answer);
    await expect(downloadLocationDatabase({ address: source.address, databaseFile, signal, now })).rejects.toThrow();
    expectOldFile();
  });

  it('gives up when the answer takes too long, before it begins and in the middle', async () => {
    writeFileSync(databaseFile, oldContent);
    const silent = await serve(() => undefined);
    const stalled = await serve((_, response) => response.write(gzipSync(content).subarray(0, 200)));
    for (const source of [silent, stalled]) {
      const download = { address: source.address, databaseFile, signal, now, limitMilliseconds: 200 };
      await expect(downloadLocationDatabase(download)).rejects.toThrow(/took too long/);
      expectOldFile();
    }
  });

  describe('by the worker', () => {
    let database: Database;
    beforeEach(async () => {
      database = await createDatabase();
    });
    const settingsFor = (source?: string) =>
      parseWorkerSettings({ FLEET_DATA_DIRECTORY: directory, FLEET_LOCATION_DATABASE_ADDRESS: source });

    it('happens only when the file is missing', async () => {
      const source = await serve((_, response) => response.end(gzipSync(content)));
      await fetchMissingLocationDatabase(database, settingsFor(source.address), signal);
      await fetchMissingLocationDatabase(database, settingsFor(source.address), signal);
      expect(source.requests).toHaveLength(1);
      expect(existsSync(databaseFile)).toBe(true);
    });

    it('is made again by the monthly refresh, and never twice at the same time', async () => {
      const source = await serve((_, response) => response.end(gzipSync(content)));
      const settings = settingsFor(source.address);
      await Promise.all([
        fetchMissingLocationDatabase(database, settings, signal),
        refreshLocationDatabase(database, settings, signal, []),
      ]);
      expect(source.requests).toHaveLength(1);
      await refreshLocationDatabase(database, settings, signal, []);
      expect(source.requests).toHaveLength(2);
      expect(await refreshLocationDatabase(database, settingsFor(), signal, [])).toMatchObject({
        skipped: expect.any(String) as string,
      });

      const failing = await serve((_, response) => response.writeHead(503).end());
      await expect(refreshLocationDatabase(database, settingsFor(failing.address), signal, [])).rejects.toThrow('503');
      expect(lookUpAddress(databaseFile, address)).toMatchObject({ city: 'New York' });
    });

    it('replaces a damaged file', async () => {
      writeFileSync(databaseFile, '');
      const source = await serve((_, response) => response.end(gzipSync(content)));
      await fetchMissingLocationDatabase(database, settingsFor(source.address), signal);
      expect(lookUpAddress(databaseFile, address)).toMatchObject({ city: 'New York' });
    });

    it('does not happen without an address', async () => {
      await fetchMissingLocationDatabase(database, settingsFor(), signal);
      expect(existsSync(databaseFile)).toBe(false);
    });

    it('ends when the worker stops, during a download and while it waits to try again', async () => {
      const silent = await serve(() => undefined);
      const failing = await serve((_, response) => response.writeHead(503).end());
      for (const source of [silent, failing]) {
        const stopping = new AbortController();
        let isFinished = false;
        const finished = fetchMissingLocationDatabase(database, settingsFor(source.address), stopping.signal).then(
          () => {
            isFinished = true;
          },
        );
        await expect.poll(() => source.requests.length).toBeGreaterThan(0);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(isFinished).toBe(false);
        stopping.abort();
        await finished;
      }
    });
  });
});
