import type { AddressEvidence, AddressScope } from './values';

interface AddressPlace {
  scope: AddressScope;
  networkInterface: string | null;
  evidence: AddressEvidence | null;
}

/**
 * What a private address is probably for, and what Fleet concludes that from. An address by itself does not tell, so each
 * sentence is also true when the conclusion is wrong.
 */
export function describeAddressPlace({ scope, networkInterface, evidence }: AddressPlace): {
  text: string | null;
  reason: string | null;
} {
  const on = networkInterface ? ` on ${networkInterface}` : '';
  if (scope === 'lan') return { text: `Home network${on}`, reason: 'This machine is at home' };
  if (scope !== 'private' || evidence === null)
    return { text: networkInterface && `On ${networkInterface}`, reason: null };
  const descriptions: Record<AddressEvidence, { text: string; reason: string }> = {
    cloud_init_anchor: {
      text: `The provider's internal address${on}`,
      reason: 'The provider calls it an anchor address in the data that it gave the machine (cloud-init)',
    },
    cloud_init_private: {
      text: `The provider's private network${on}`,
      reason: 'The provider calls it a private address in the data that it gave the machine (cloud-init)',
    },
    shared_interface: {
      text: `Internal address on the public interface${networkInterface ? ` ${networkInterface}` : ''} (usually the provider's)`,
      reason: 'A public address is on the same network interface',
    },
    separate_interface: {
      text: `Private network${on}`,
      reason: 'This is a virtual machine, and no public address is on the same network interface',
    },
  };
  return descriptions[evidence];
}
