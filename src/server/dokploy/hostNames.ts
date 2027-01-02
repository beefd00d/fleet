import { domainToASCII } from 'node:url';

const wildcardStart = '*.';

/** As DNS writes it: Dokploy keeps a name as the owner typed it, also with capitals or other letters than a to z. */
export function normalizeHost(host: string): string {
  const [start, rest] = host.startsWith(wildcardStart) ? [wildcardStart, host.slice(wildcardStart.length)] : ['', host];
  return `${start}${domainToASCII(rest) || rest.toLowerCase()}`;
}

export const isWildcardHost = (host: string) => host.startsWith(wildcardStart);

/** Whether a site that is set up for `host` answers for `name`. A wildcard stands for one label, as in a certificate. */
export const isHostFor = (host: string, name: string) =>
  host === name || (isWildcardHost(host) && name.split('.').slice(1).join('.') === host.slice(wildcardStart.length));
