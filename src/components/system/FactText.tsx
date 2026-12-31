import type { Fact } from '../../server/systemDetails/describeData';

/** What is known about one thing, in one line that wraps. */
export function FactText({ facts }: { facts: Fact[] }) {
  if (facts.length === 0) return null;
  return (
    <div className="wrap-anywhere text-text-secondary">
      {facts.map(({ label, text }) => (label ? `${label}: ${text}` : text)).join(' · ')}
    </div>
  );
}
