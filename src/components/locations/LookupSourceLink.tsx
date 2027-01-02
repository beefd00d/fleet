import type { LookupSource } from '../../shared';

const sources: Record<LookupSource, { address: string; text: string }> = {
  // The license of its data asks for this link.
  'db-ip': { address: 'https://db-ip.com', text: 'IP Geolocation by DB-IP' },
  // So does the one of GeoLite2. Its full sentence is on the page of the integrations.
  geolite2: { address: 'https://www.maxmind.com', text: 'GeoLite Data created by MaxMind' },
  iplocate: { address: 'https://iplocate.io', text: 'from iplocate.io' },
};

/** Says who found a value that is about an IP address. Null is a place from before Fleet remembered it, which DB-IP found. */
export function LookupSourceLink({ source }: { source: LookupSource | null }) {
  const { address, text } = sources[source ?? 'db-ip'];
  return (
    <a href={address} target="_blank" rel="noreferrer">
      {text}
    </a>
  );
}
