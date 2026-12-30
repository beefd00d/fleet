import { NODATA, NOTFOUND } from 'node:dns';
import { Resolver } from 'node:dns/promises';

const lookupTimeoutMilliseconds = 3000;

/** The addresses of a full name on the tailnet, none when no machine has it. Throws when nobody answers. */
export type TailnetLookup = (fullName: string) => Promise<string[]>;

/** Asks the resolver of the system. On the central machine that is Tailscale's, so this needs no rights at Tailscale. */
export const lookUpTailnetAddresses: TailnetLookup = async (fullName) => {
  const resolver = new Resolver({ timeout: lookupTimeoutMilliseconds, tries: 1 });
  const answers = await Promise.all([
    resolver.resolve4(fullName).catch(noneWhenUnknown),
    resolver.resolve6(fullName).catch(noneWhenUnknown),
  ]);
  return answers.flat();
};

function noneWhenUnknown(error: unknown): string[] {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (code === NOTFOUND || code === NODATA) return [];
  throw error;
}
