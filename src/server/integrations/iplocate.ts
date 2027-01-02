import { z } from 'zod';
import { countryCodeSchema } from '../../shared';
import { readLimitedText } from './limitedText';

/** Short, because the owner waits for the answer, and Fleet has another way to find the city. */
const answerLimitMilliseconds = 3000;
const mostBytes = 64 * 1024;
const longestText = 100;
const success = 200;
const notFound = 404;
const tooManyRequests = 429;
/** The documentation says 401 for a wrong key, and the service's own libraries expect 403. */
const refusedKeyStatuses: readonly number[] = [401, 403];

/** Providers choose these texts, so they are cut and have nothing invisible in them. */
const shownText = z
  .string()
  .nullish()
  .transform((text) => text?.replace(/\p{C}/gu, '').trim().slice(0, longestText) || null);

/** The fields that Fleet uses. `hosting` is left out for an address whose provider is not known. */
const answerSchema = z.object({
  country_code: countryCodeSchema.nullish(),
  subdivision: shownText,
  city: shownText,
  asn: z.object({ asn: shownText, name: shownText }).nullish(),
  privacy: z.object({ is_hosting: z.boolean().nullish() }).nullish(),
  hosting: z.object({ provider: shownText, region: shownText, service: shownText }).nullish(),
});

/** What iplocate.io says about an address. Null is what it does not know. */
export interface AddressFacts {
  country: string | null;
  region: string | null;
  city: string | null;
  /** Such as `AS64500`. */
  networkNumber: string | null;
  networkName: string | null;
  isHosting: boolean | null;
  hostingProvider: string | null;
  hostingRegion: string | null;
  hostingService: string | null;
}

/** The message is a sentence for the owner, without the key. */
export class IplocateError extends Error {}

interface Question {
  /** Where the API is. */
  service: string;
  key: string;
  address: string;
  signal?: AbortSignal | undefined;
}

/** Sends one address to iplocate.io. Throws an `IplocateError` when there is no answer that Fleet can use. */
export async function askIplocate({ service, key, address, signal }: Question): Promise<AddressFacts> {
  const limit = AbortSignal.timeout(answerLimitMilliseconds);
  let status: number;
  let text: string;
  try {
    const response = await fetch(`${service}/lookup/${address}`, {
      // In a header, because addresses of pages end up in logs on the way.
      headers: { 'X-API-Key': key, 'User-Agent': 'Fleet' },
      // The key must not follow to another address.
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
    status = response.status;
    text = await readLimitedText(response, mostBytes);
  } catch (error) {
    signal?.throwIfAborted();
    throw new IplocateError(
      limit.aborted
        ? 'iplocate.io did not respond in time'
        : 'iplocate.io cannot be reached, or its response was cut off',
      { cause: error },
    );
  }
  if (status === notFound) return describeAnswer({});
  const refusal = describeRefusal(status);
  if (refusal) throw new IplocateError(refusal);
  try {
    return describeAnswer(JSON.parse(text));
  } catch {
    // Without the cause, because it can repeat the answer.
    throw new IplocateError('iplocate.io sent a response that Fleet does not understand');
  }
}

function describeRefusal(status: number): string | null {
  if (refusedKeyStatuses.includes(status)) {
    return 'iplocate.io does not accept this API key. Copy it again, and use a key that is not restricted to a website';
  }
  if (status === tooManyRequests) {
    return 'This API key has reached its request limit. The free plan of iplocate.io allows 1,000 requests a day';
  }
  return status === success ? null : `iplocate.io responded with HTTP ${status}`;
}

function describeAnswer(answer: unknown): AddressFacts {
  const { country_code: country, subdivision, city, asn, privacy, hosting } = answerSchema.parse(answer);
  return {
    country: country ?? null,
    region: subdivision,
    city,
    networkNumber: asn?.asn ?? null,
    networkName: asn?.name ?? null,
    isHosting: privacy?.is_hosting ?? null,
    hostingProvider: hosting?.provider ?? null,
    hostingRegion: hosting?.region ?? null,
    hostingService: hosting?.service ?? null,
  };
}
