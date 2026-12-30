import { createWriteStream } from 'node:fs';
import { readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { Reader, type Response as LookupRecord } from 'mmdb-lib';
import { z } from 'zod';
import { countryCodeSchema } from '../../shared';

const databaseTypeStart = 'DBIP-City';
const monthPlaceholder = '{month}';
/** The code for an address that is not in any country. */
const noCountry = 'ZZ';
const notFound = 404;
const downloadLimitMilliseconds = 10 * 60_000;
const largestDatabaseBytes = 1_000_000_000;
const privateFileMode = 0o600;

const namedSchema = z.object({ names: z.object({ en: z.string() }) });

/** The fields that Fleet uses. The record has more, and an entry without a city lacks that part. */
export const addressRecordSchema = z.object({
  country: z.object({ iso_code: countryCodeSchema }).optional(),
  subdivisions: z.array(namedSchema).optional(),
  city: namedSchema.optional(),
});

export interface DetectedPlace {
  country: string;
  region: string | null;
  city: string | null;
}

export const locationDatabaseFileIn = (dataDirectory: string) => join(dataDirectory, 'dbip-city-lite.mmdb');

/**
 * Where the database says that an address is, or null when it does not know. Nothing leaves the machine. Throws when
 * the file is missing or damaged. The file is not kept in memory, because it is over 100 MB and seldom needed.
 */
export async function lookUpAddress(databaseFile: string, address: string): Promise<DetectedPlace | null> {
  const record = (await readCityDatabase(databaseFile)).get(address);
  if (record === null) return null;
  const { country, subdivisions, city } = addressRecordSchema.parse(record);
  if (!country || country.iso_code === noCountry) return null;
  return {
    country: country.iso_code,
    region: subdivisions?.[0]?.names.en || null,
    // A district can follow in brackets, such as `Toronto (Old Toronto)`.
    city: city?.names.en.replace(/\s*\(.*\)$/, '') || null,
  };
}

const readsInProgress = new Map<string, Promise<Reader<LookupRecord>>>();

/** Lookups at the same moment share one copy in memory. */
function readCityDatabase(databaseFile: string): Promise<Reader<LookupRecord>> {
  const inProgress = readsInProgress.get(databaseFile);
  if (inProgress) return inProgress;
  const reading = readFile(databaseFile)
    .then(openCityDatabase)
    .finally(() => readsInProgress.delete(databaseFile));
  readsInProgress.set(databaseFile, reading);
  return reading;
}

/** False when the file is missing or damaged, for example by a power cut. */
export const isLocationDatabaseUsable = (databaseFile: string): Promise<boolean> =>
  readCityDatabase(databaseFile).then(
    () => true,
    () => false,
  );

function openCityDatabase(content: Buffer): Reader<LookupRecord> {
  const reader = new Reader<LookupRecord>(content);
  if (!reader.metadata.databaseType.startsWith(databaseTypeStart)) {
    throw new Error(`This is a database of the type ${reader.metadata.databaseType}, not of cities`);
  }
  return reader;
}

interface Download {
  /** The address of the compressed file. `{month}` becomes the month, such as 2026-12. */
  address: string;
  databaseFile: string;
  signal: AbortSignal;
  limitMilliseconds?: number;
  now?: Date;
}

/** Gets the database of this month and puts it in the place of the old one, which stays when anything goes wrong. */
export async function downloadLocationDatabase(download: Download): Promise<void> {
  const { address, databaseFile, limitMilliseconds = downloadLimitMilliseconds, now = new Date() } = download;
  const timeout = AbortSignal.timeout(limitMilliseconds);
  const signal = AbortSignal.any([download.signal, timeout]);
  const temporaryFile = `${databaseFile}.new`;
  try {
    const body = await requestNewest(address, now, signal);
    await pipeline(
      body,
      createGunzip(),
      limitSize(largestDatabaseBytes),
      createWriteStream(temporaryFile, { mode: privateFileMode }),
      { signal },
    );
    openCityDatabase(await readFile(temporaryFile));
    await rename(temporaryFile, databaseFile);
  } catch (error) {
    throw timeout.aborted ? new Error('The download of the location database took too long', { cause: error }) : error;
  } finally {
    await rm(temporaryFile, { force: true });
  }
}

/** On the first days of a month its file may not be there yet, so the one of the month before is good enough. */
async function requestNewest(address: string, now: Date, signal: AbortSignal) {
  const monthBefore = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1));
  let response = await fetch(addressForMonth(address, now), { signal });
  if (response.status === notFound && address.includes(monthPlaceholder)) {
    response = await fetch(addressForMonth(address, monthBefore), { signal });
  }
  if (!response.ok || !response.body) {
    throw new Error(`The download of the location database was answered with ${response.status}`);
  }
  return response.body;
}

const addressForMonth = (address: string, month: Date) =>
  address.replace(monthPlaceholder, month.toISOString().slice(0, 'YYYY-MM'.length));

function limitSize(largestBytes: number) {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      done(size > largestBytes ? new Error('The location database is larger than expected') : null, chunk);
    },
  });
}
