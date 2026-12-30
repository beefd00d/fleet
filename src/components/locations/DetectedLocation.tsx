import { Alert } from 'antd';
import type { LocationSuggestion } from '../../shared';

const lookupSourceAddress = 'https://db-ip.com';

interface DetectedLocationProps {
  /** Null when the server gave no answer. */
  suggestion: LocationSuggestion | null;
  isLoading: boolean;
  /** How the lookup differs from the place that is chosen now, or null. */
  disagreement: string | null;
}

/** What the lookup of an address found. It only suggests: when it disagrees with the owner, the owner is right. */
export function DetectedLocation({ suggestion, isLoading, disagreement }: DetectedLocationProps) {
  if (isLoading) return <p className="mb-4">Looking up the address...</p>;
  if (!suggestion?.detected) {
    return <p className="mb-4">{suggestion?.note ?? 'The lookup does not work. Choose the location yourself'}.</p>;
  }
  return (
    <div className="mb-4">
      <p className="mb-2">
        Detected from IP: <strong>{suggestion.detected}</strong>. {/* The license of the lookup's data asks for it. */}
        <a href={lookupSourceAddress} target="_blank" rel="noreferrer">
          IP Geolocation by DB-IP
        </a>
      </p>
      {suggestion.note && <p className="mb-4">{suggestion.note}.</p>}
      {disagreement && (
        <Alert
          type="warning"
          showIcon
          title={disagreement}
          description="Your choice is kept. Lookups are often wrong."
        />
      )}
    </div>
  );
}
