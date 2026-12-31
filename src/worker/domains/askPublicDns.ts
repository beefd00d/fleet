import { Resolver } from 'node:dns/promises';
import { normalizeAddress } from '../../server/machines/addressScope';

/** Cloudflare, Google and Quad9. Each keeps answers of its own, as those of visitors do. */
export const publicDnsServers = ['1.1.1.1', '8.8.8.8', '9.9.9.9'] as const;

const answerMilliseconds = 5000;
const tries = 2;
/** The server answered that there is no such record. */
const emptyCodes = ['ENODATA', 'ENOTFOUND'];

/** The addresses that a public DNS server gives for a name, empty when there are none. Null without an answer. */
export async function askPublicDns(
  server: string,
  { name, type }: { name: string; type: 'A' | 'AAAA' },
  signal: AbortSignal,
): Promise<string[] | null> {
  signal.throwIfAborted();
  const resolver = new Resolver({ timeout: answerMilliseconds, tries });
  resolver.setServers([server]);
  const stop = () => resolver.cancel();
  signal.addEventListener('abort', stop, { once: true });
  try {
    const addresses = type === 'A' ? await resolver.resolve4(name) : await resolver.resolve6(name);
    return addresses.map(normalizeAddress);
  } catch (error) {
    signal.throwIfAborted();
    const code = error instanceof Error && 'code' in error ? String(error.code) : '';
    return emptyCodes.includes(code) ? [] : null;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}
