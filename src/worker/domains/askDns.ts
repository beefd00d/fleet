import { Resolver } from 'node:dns/promises';
import { normalizeAddress } from '../../server/machines/addressScope';

/** Cloudflare, Google and Quad9. Each keeps answers of its own, as those of visitors do. */
export const publicDnsServers = ['1.1.1.1', '8.8.8.8', '9.9.9.9'] as const;

/** For all tries together. Short, because a look that finds nobody holds up the jobs after it. */
const answerMilliseconds = 1500;
/** The server answered that there is no such record. */
const emptyCodes = ['ENODATA', 'ENOTFOUND'];

/** The addresses that a DNS server gives for a name, empty when there are none. Null without an answer. */
export function askDnsServer(
  server: string,
  { name, type }: { name: string; type: 'A' | 'AAAA' },
  signal: AbortSignal,
): Promise<string[] | null> {
  return ask((resolver) => {
    resolver.setServers([server]);
    return type === 'A' ? resolver.resolve4(name) : resolver.resolve6(name);
  }, signal);
}

/** The IPv4 addresses of a nameserver, from the DNS server of this machine. Empty when they cannot be found. */
export const findNameserver = async (host: string, signal: AbortSignal): Promise<string[]> =>
  (await ask((resolver) => resolver.resolve4(host), signal)) ?? [];

async function ask(question: (resolver: Resolver) => Promise<string[]>, signal: AbortSignal): Promise<string[] | null> {
  signal.throwIfAborted();
  const resolver = new Resolver({ timeout: answerMilliseconds, tries: 1 });
  const stop = () => resolver.cancel();
  // The time of the resolver is for each server of this machine, and there can be several.
  const limit = setTimeout(stop, answerMilliseconds);
  signal.addEventListener('abort', stop, { once: true });
  try {
    return (await question(resolver)).map(normalizeAddress);
  } catch (error) {
    signal.throwIfAborted();
    const code = error instanceof Error && 'code' in error ? String(error.code) : '';
    return emptyCodes.includes(code) ? [] : null;
  } finally {
    clearTimeout(limit);
    signal.removeEventListener('abort', stop);
  }
}
