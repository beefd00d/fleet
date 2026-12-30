import { Alert } from 'antd';
import type { LocationChoice } from '../../server/locations/searchLocations';
import { locationText } from './locationText';

const lookupSourceAddress = 'https://db-ip.com';

interface DetectedLocationProps {
  /** The text of the lookup, or null when it found nothing. */
  detected: string | null;
  isLoading: boolean;
  suggested: LocationChoice | null;
  chosen: LocationChoice | null;
}

/** What the lookup of an address found. It only suggests: when it disagrees with the owner, the owner is right. */
export function DetectedLocation({ detected, isLoading, suggested, chosen }: DetectedLocationProps) {
  if (isLoading) return <p className="mb-4">Looking up the address...</p>;
  if (detected === null) return <p className="mb-4">The address gave no location. Choose it yourself.</p>;
  const disagrees = chosen !== null && suggested !== null && chosen.id !== suggested.id;
  return (
    <div className="mb-4">
      <p className="mb-2">
        Detected from IP: <strong>{detected}</strong>. {/* The license of the lookup's data asks for this link. */}
        <a href={lookupSourceAddress} target="_blank" rel="noreferrer">
          IP Geolocation by DB-IP
        </a>
      </p>
      {suggested === null && <p className="mb-4">No place in Fleet fits it, so choose one yourself.</p>}
      {disagrees && (
        <Alert
          type="warning"
          showIcon
          title={`The lookup says ${detected}, and you chose ${locationText(chosen)}`}
          description="Your choice is kept. Lookups are often wrong."
        />
      )}
    </div>
  );
}
