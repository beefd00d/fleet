import type { MachinePage } from '../../server/machines/readMachine';

const describe = ({ isUp, age }: MachinePage['sources'][number]) => {
  const state = isUp === null ? 'does not say whether it is online' : isUp ? 'online' : 'offline';
  if (age === 'old') return `${state} (old data)`;
  return age === 'off' ? `${state} (no longer read)` : state;
};

/** What each outside service said about the machine, and when. */
export function MachineSources({ sources }: { sources: MachinePage['sources'] }) {
  if (sources.length === 0) return null;
  return (
    <ul className="m-0 mt-1 list-none p-0 text-text-secondary" aria-label="Monitoring">
      {sources.map((source) => (
        <li key={source.label}>
          {source.label}: {describe(source)}, read {source.readAt}
        </li>
      ))}
    </ul>
  );
}
