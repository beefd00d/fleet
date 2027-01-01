import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { findPlace, limitSize, privateFileMode, readIpDatabase, type DetectedPlace } from './ipDatabase';

const databaseTypeStart = 'DBIP-City';
const monthPlaceholder = '{month}';
const notFound = 404;
const downloadLimitMilliseconds = 10 * 60_000;

export const locationDatabaseFileIn = (dataDirectory: string) => join(dataDirectory, 'dbip-city-lite.mmdb');

/**
 * Where the database says that an address is, or null when it does not know. Nothing leaves the machine. Throws when
 * the file is missing or damaged.
 */
export const lookUpAddress = (databaseFile: string, address: string): DetectedPlace | null =>
  readIpDatabase(databaseFile, databaseTypeStart, (reader) => findPlace(reader, address));

/** False when the file is missing or damaged, for example by a power cut. */
export function isLocationDatabaseUsable(databaseFile: string): boolean {
  try {
    return readIpDatabase(databaseFile, databaseTypeStart, () => true);
  } catch {
    return false;
  }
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
    await pipeline(body, createGunzip(), limitSize(), createWriteStream(temporaryFile, { mode: privateFileMode }), {
      signal,
    });
    readIpDatabase(temporaryFile, databaseTypeStart, () => undefined);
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
