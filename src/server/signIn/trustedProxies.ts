import { readFileSync } from 'node:fs';
import { gatewayKeyword, getWebSettings } from '../settings';

const routeTableFile = '/proc/net/route';
const defaultDestination = '00000000';

/** Replaces the word `gateway` with the address of the container's default router. */
export function resolveTrustedProxies(
  configured: readonly string[],
  readRouteTable = () => readFileSync(routeTableFile, 'utf8'),
): ReadonlySet<string> {
  return new Set(configured.map((proxy) => (proxy === gatewayKeyword ? findDefaultGateway(readRouteTable()) : proxy)));
}

function findDefaultGateway(routeTable: string): string {
  for (const line of routeTable.split('\n').slice(1)) {
    const [, destination, gateway] = line.trim().split(/\s+/);
    if (destination === defaultDestination && gateway && gateway !== defaultDestination) {
      // The kernel prints the four bytes in reverse, such as 010011AC for 172.17.0.1.
      return Buffer.from(gateway, 'hex').reverse().join('.');
    }
  }
  throw new Error(`FLEET_TRUSTED_PROXIES says "${gatewayKeyword}", but this container has no default route`);
}

let trustedProxies: ReadonlySet<string> | undefined;

/** The trusted addresses of the running web process. */
export function getTrustedProxies(): ReadonlySet<string> {
  return (trustedProxies ??= resolveTrustedProxies(getWebSettings().FLEET_TRUSTED_PROXIES));
}
