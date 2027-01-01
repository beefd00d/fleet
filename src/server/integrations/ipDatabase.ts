import { Transform } from 'node:stream';
import { Reader, type Response as LookupRecord } from 'mmdb-lib';
import { z } from 'zod';
import { countryCodeSchema } from '../../shared';
import { withFileBuffer } from './fileBuffer';

// The format of MaxMind (https://maxmind.github.io/MaxMind-DB/), which DB-IP uses too.

/** The code of DB-IP for an address that is not in any country. */
const noCountry = 'ZZ';
/** It comes before the metadata, which the format allows only in this many bytes at the end. */
const metadataMarker = Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1');
const largestMetadataBytes = 128 * 1024;
const largestDatabaseBytes = 1_000_000_000;
export const privateFileMode = 0o600;

const namedSchema = z.object({ names: z.object({ en: z.string() }) });

/** The fields that Fleet uses. The record has more, and an entry without a city lacks that part. */
const addressRecordSchema = z.object({
  country: z.object({ iso_code: countryCodeSchema }).optional(),
  subdivisions: z.array(namedSchema).optional(),
  city: namedSchema.optional(),
});

export interface DetectedPlace {
  country: string;
  region: string | null;
  city: string | null;
}

/**
 * Opens a database whose type starts with `typeStart`. Reads only the parts that it needs, because the file can be over 100 MB and `web` has
 * little memory. Throws when the file is missing, damaged or of another type.
 */
export function readIpDatabase<Answer>(
  databaseFile: string,
  typeStart: string,
  work: (reader: Reader<LookupRecord>) => Answer,
): Answer {
  return withFileBuffer(databaseFile, (content) => {
    // `mmdb-lib` would search the whole file for it, byte by byte.
    const end = content.subarray(Math.max(0, content.length - largestMetadataBytes), content.length);
    const metadataStart = end.lastIndexOf(metadataMarker) + metadataMarker.length;
    if (metadataStart < metadataMarker.length || metadataStart === end.length)
      throw new Error('The location database is damaged');
    const reader = new Reader<LookupRecord>(content);
    if (!reader.metadata.databaseType.startsWith(typeStart)) {
      throw new Error(`This is a database of the type ${reader.metadata.databaseType}, not ${typeStart}`);
    }
    return work(reader);
  });
}

/** Where a database of cities says that an address is, or null when it does not know. */
export function findPlace(reader: Reader<LookupRecord>, address: string): DetectedPlace | null {
  const record = reader.get(address);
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

/** Ends a download that is larger than any of these databases. */
export function limitSize() {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      done(size > largestDatabaseBytes ? new Error('The location database is larger than expected') : null, chunk);
    },
  });
}
