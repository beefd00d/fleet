import { createHash } from 'node:crypto';
import { createWriteStream, rmSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { z } from 'zod';
import type { MaxmindKeys } from '../../shared';
import { isDiskFull } from '../disk';
import { findPlace, limitSize, privateFileMode, readIpDatabase, type DetectedPlace } from './ipDatabase';
import { readLimitedText } from './limitedText';
import { extractFromTar } from './tarExtract';

/** The cities, and the networks with their owners. */
export const geoLiteEditions = ['GeoLite2-City', 'GeoLite2-ASN'] as const;
export type GeoLiteEdition = (typeof geoLiteEditions)[number];

/**
 * The license asks to destroy an old version within 30 days after a newer one came out. Counted from the day on which the version itself was made,
 * because Fleet cannot know about a newer one while its downloads fail.
 */
const allowedDays = 30;
const dayMilliseconds = 24 * 60 * 60_000;
const answerLimitMilliseconds = 10_000;
const downloadLimitMilliseconds = 10 * 60_000;
const mostBytes = 64 * 1024;
const success = 200;
const unauthorized = 401;
const forbidden = 403;
const tooManyRequests = 429;
const millisecondsPerSecond = 1000;

const newestSchema = z.object({
  databases: z
    .array(
      z.object({
        edition_id: z.string(),
        md5: z.string().regex(/^[0-9a-f]{32}$/i),
        build_epoch: z.number().int().positive(),
      }),
    )
    .length(1),
});
const networkSchema = z.object({
  autonomous_system_number: z.number().int(),
  autonomous_system_organization: z.string().optional(),
});

/** The message is a sentence for the owner, without the keys. */
export class MaxmindError extends Error {}
/** MaxMind does not let these keys download. */
export class RefusedKeysError extends MaxmindError {}

export const geoLiteFileIn = (dataDirectory: string, edition: GeoLiteEdition) =>
  join(dataDirectory, `${edition.toLowerCase()}.mmdb`);
const temporaryFileOf = (file: string) => `${file}.new`;

/** Opens the file only while its license allows that. */
function readGeoLite<Answer>(
  dataDirectory: string,
  edition: GeoLiteEdition,
  work: Parameters<typeof readIpDatabase<Answer>>[2],
  now = Date.now(),
): Answer {
  return readIpDatabase(geoLiteFileIn(dataDirectory, edition), edition, (reader) => {
    const { buildEpoch } = reader.metadata;
    if (now - buildEpoch.getTime() > allowedDays * dayMilliseconds) {
      const day = buildEpoch.toISOString().slice(0, 'YYYY-MM-DD'.length);
      throw new MaxmindError(
        `The database ${edition} is from ${day}. The license does not allow a database older than ${allowedDays} days`,
      );
    }
    return work(reader);
  });
}

/** Where GeoLite2 City says that an address is, or null when it does not know. Throws when Fleet has no file that it may use. */
export const findGeoLitePlace = (dataDirectory: string, address: string, now?: number): DetectedPlace | null =>
  readGeoLite(dataDirectory, 'GeoLite2-City', (reader) => findPlace(reader, address), now);

export interface Network {
  networkNumber: string;
  networkName: string | null;
}

/** The network of an address, or null when GeoLite2 ASN does not know. Throws like `findGeoLitePlace`. */
export const findGeoLiteNetwork = (dataDirectory: string, address: string, now?: number): Network | null =>
  readGeoLite(
    dataDirectory,
    'GeoLite2-ASN',
    (reader) => {
      const record = reader.get(address);
      if (record === null) return null;
      const { autonomous_system_number: number, autonomous_system_organization: name } = networkSchema.parse(record);
      return { networkNumber: `AS${number}`, networkName: name || null };
    },
    now,
  );

export type GeoLiteState =
  { status: 'usable'; builtAt: Date } | { status: 'missing' } | { status: 'unusable'; problem: string };

/** Whether the file can answer now. It never throws. */
export function readGeoLiteState(dataDirectory: string, edition: GeoLiteEdition, now?: number): GeoLiteState {
  try {
    return readGeoLite(
      dataDirectory,
      edition,
      ({ metadata }) => ({ status: 'usable', builtAt: metadata.buildEpoch }),
      now,
    );
  } catch (error) {
    if (error instanceof MaxmindError) return { status: 'unusable', problem: error.message };
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { status: 'missing' }
      : { status: 'unusable', problem: `The database ${edition} is damaged` };
  }
}

export function deleteGeoLite(dataDirectory: string, editions: readonly GeoLiteEdition[] = geoLiteEditions) {
  for (const edition of editions) {
    const file = geoLiteFileIn(dataDirectory, edition);
    rmSync(file, { force: true });
    rmSync(temporaryFileOf(file), { force: true });
  }
}

interface Question {
  /** Where the downloads are. */
  service: string;
  keys: MaxmindKeys;
  edition: GeoLiteEdition;
  signal?: AbortSignal | undefined;
}

/** Asks which version is the newest. It counts as no download, so it also tests the keys. */
export async function findNewestGeoLite({ service, keys, edition, signal }: Question) {
  const { status, text } = await ask(
    `${service}/geoip/updates/metadata?edition_id=${edition}`,
    { headers: describeCaller(keys), redirect: 'manual' },
    { signal, limitMilliseconds: answerLimitMilliseconds },
    async (response) => ({ status: response.status, text: await readLimitedText(response, mostBytes) }),
  );
  throwRefusal(status);
  try {
    const [newest] = newestSchema.parse(JSON.parse(text)).databases;
    if (newest?.edition_id !== edition) throw new Error('Another database');
    return { md5: newest.md5.toLowerCase(), buildEpoch: newest.build_epoch };
  } catch {
    // Without the cause, because it can repeat the answer.
    throw new MaxmindError('MaxMind sent a response that Fleet does not understand');
  }
}

/** Gets the newest version when Fleet does not have it yet. The old file stays when anything goes wrong. */
export async function downloadGeoLite({
  dataDirectory,
  limitMilliseconds = downloadLimitMilliseconds,
  ...question
}: Question & { dataDirectory: string; limitMilliseconds?: number }): Promise<'downloaded' | 'newest already'> {
  const { service, keys, edition, signal } = question;
  const newest = await findNewestGeoLite(question);
  const present = readGeoLiteState(dataDirectory, edition);
  if (present.status === 'usable' && present.builtAt.getTime() === newest.buildEpoch * millisecondsPerSecond) {
    return 'newest already';
  }

  const file = geoLiteFileIn(dataDirectory, edition);
  const temporaryFile = temporaryFileOf(file);
  const parameters = new URLSearchParams({ build_epoch: String(newest.buildEpoch), suffix: 'tar.gz' });
  const checksum = createHash('md5');
  try {
    await ask(
      `${service}/geoip/databases/${edition}/download?${parameters}`,
      // It leads to a storage of another company. `fetch` leaves the keys out there.
      { headers: describeCaller(keys) },
      { signal, limitMilliseconds },
      async (response, limited) => {
        throwRefusal(response.status);
        if (!response.body) throw new Error('The response is empty');
        await pipeline(
          response.body,
          createGunzip(),
          limitSize(),
          extractFromTar('.mmdb'),
          new Transform({
            transform(chunk: Buffer, _encoding, done) {
              checksum.update(chunk);
              done(null, chunk);
            },
          }),
          createWriteStream(temporaryFile, { mode: privateFileMode }),
          { signal: limited },
        );
      },
    );
    if (checksum.digest('hex') !== newest.md5) {
      throw new MaxmindError(`The checksum of ${edition} is wrong, so Fleet did not use the download`);
    }
    readIpDatabase(temporaryFile, edition, () => undefined);
    await rename(temporaryFile, file);
    return 'downloaded';
  } finally {
    await rm(temporaryFile, { force: true });
  }
}

async function ask<Answer>(
  address: string,
  options: RequestInit,
  { signal, limitMilliseconds }: { signal: AbortSignal | undefined; limitMilliseconds: number },
  read: (response: Response, signal: AbortSignal) => Promise<Answer>,
): Promise<Answer> {
  const limit = AbortSignal.timeout(limitMilliseconds);
  const limited = signal ? AbortSignal.any([signal, limit]) : limit;
  try {
    return await read(await fetch(address, { ...options, signal: limited }), limited);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof MaxmindError || isDiskFull(error)) throw error;
    throw new MaxmindError(
      limit.aborted ? 'MaxMind did not respond in time' : 'MaxMind cannot be reached, or its response was cut off',
      { cause: error },
    );
  }
}

const describeCaller = ({ accountId, licenseKey }: MaxmindKeys) => ({
  Authorization: `Basic ${Buffer.from(`${accountId}:${licenseKey}`).toString('base64')}`,
  'User-Agent': 'Fleet',
});

function throwRefusal(status: number) {
  if (status === unauthorized) throw new RefusedKeysError('MaxMind does not accept this account ID and license key');
  if (status === forbidden) {
    throw new RefusedKeysError('MaxMind accepts the keys, but this account has no permission to download GeoLite2');
  }
  if (status === tooManyRequests) {
    throw new MaxmindError('This MaxMind account has reached its download limit. GeoLite2 allows 30 downloads a day');
  }
  if (status !== success) throw new MaxmindError(`MaxMind responded with HTTP ${status}`);
}
