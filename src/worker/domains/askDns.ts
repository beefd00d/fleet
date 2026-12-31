import { Resolver } from 'node:dns/promises';
import { normalizeAddress } from '../../server/machines/addressScope';

/** Cloudflare, Google and Quad9. Each keeps answers of its own, as those of visitors do. */
export const publicDnsServers = ['1.1.1.1', '8.8.8.8', '9.9.9.9'] as const;

/** For both questions together. Short, because a look that finds nobody holds up the jobs after it. */
const answerMilliseconds = 2000;
/** About one packet in a hundred is lost, so without an answer until then Fleet asks once more. Either answer counts. */
const secondQuestionMilliseconds = 700;
const mostQuestions = 2;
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

const ask = (question: (resolver: Resolver) => Promise<string[]>, signal: AbortSignal): Promise<string[] | null> =>
  new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const resolvers: Resolver[] = [];
    let failures = 0;
    let hasEnded = false;
    const end = (settle: () => void) => {
      if (hasEnded) return;
      hasEnded = true;
      clearTimeout(limit);
      clearTimeout(second);
      signal.removeEventListener('abort', stop);
      resolvers.forEach((resolver) => resolver.cancel());
      settle();
    };
    const askOnce = () => {
      const resolver = new Resolver({ timeout: answerMilliseconds, tries: 1 });
      resolvers.push(resolver);
      question(resolver).then(
        (found) => end(() => resolve(found.map(normalizeAddress))),
        (error: unknown) => {
          const code = error instanceof Error && 'code' in error ? String(error.code) : '';
          failures += 1;
          if (emptyCodes.includes(code)) end(() => resolve([]));
          else if (failures === mostQuestions) end(() => resolve(null));
        },
      );
    };
    const stop = () => end(() => reject(signal.reason as Error));
    // The time of the resolver is for each server of this machine, and there can be several.
    const limit = setTimeout(() => end(() => resolve(null)), answerMilliseconds);
    const second = setTimeout(askOnce, secondQuestionMilliseconds);
    signal.addEventListener('abort', stop, { once: true });
    askOnce();
  });
