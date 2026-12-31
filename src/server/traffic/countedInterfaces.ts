import type { HostingKind } from '../../shared';
import type { PulseSnapshot } from '../integrations/pulse';
import { describeAddress } from '../machines/addressScope';

/** Their traffic also goes through the network card, so it would count twice. */
const virtualName = /^(lo$|tailscale|docker|veth|br-|virbr|vnet|tap|tun|wg|zt|cni|flannel|dummy|ifb)/;
/** Such as `eth0` for the VLAN `eth0.100`. */
const parentOf = (name: string) => name.split(/[.@]/)[0] ?? name;

/**
 * The network cards whose traffic the provider counts, each once however many addresses it has. Where the provider translates the
 * public address, no card has one, and the one that leads to the internet counts. None at home, where nobody counts.
 */
export function findCountedInterfaces(
  { networks, gatewayInterface }: Pick<PulseSnapshot, 'networks' | 'gatewayInterface'>,
  hosting: HostingKind,
) {
  if (hosting === 'home') return [];
  const cards = [...new Map(networks.map((network) => [network.name, network])).values()].filter(
    ({ name }) => !virtualName.test(name),
  );
  const open = cards.filter(({ addresses }) =>
    addresses.some((address) => describeAddress(address).scope === 'public'),
  );
  const counted = open.length > 0 ? open : cards.filter(({ name }) => name === gatewayInterface);
  const names = new Set(counted.map(({ name }) => name));
  return counted.filter(({ name }) => parentOf(name) === name || !names.has(parentOf(name)));
}
