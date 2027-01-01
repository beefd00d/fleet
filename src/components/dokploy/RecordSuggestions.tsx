import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert } from 'antd';
import { recordSuggestionsQuery } from '../../functions/dokploy';
import type { RecordSuggestion } from '../../shared';

const describe = ({ present, serviceName, machineName }: RecordSuggestion) =>
  present
    ? `points at ${present.machineName}, but ${serviceName} runs on ${machineName}`
    : `has no record. ${serviceName} runs on ${machineName}`;

interface RecordSuggestionsProps {
  isShown: (suggestion: RecordSuggestion) => boolean;
  /** The domains that the page is limited to, for the way back. */
  chosen: string | undefined;
}

/** The names in Dokploy that do not lead to their machine. Nothing is changed before the owner saves it on the next page. */
export function RecordSuggestions({ isShown, chosen }: RecordSuggestionsProps) {
  const { data = [] } = useQuery(recordSuggestionsQuery());
  const suggestions = data.filter(isShown);
  if (suggestions.length === 0) return null;
  return (
    <Alert
      type="info"
      showIcon
      title={`${suggestions.length} ${suggestions.length === 1 ? 'name' : 'names'} in Dokploy ${suggestions.length === 1 ? 'does' : 'do'} not lead to the machine of the service`}
      description={
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {suggestions.map((suggestion) => {
            const { host, domainName, machineId, present } = suggestion;
            const search = present?.recordId
              ? { record: present.recordId, from: chosen }
              : { from: chosen, domain: domainName, name: host, machine: machineId };
            return (
              <li key={host} className="wrap-anywhere">
                <strong>{host}</strong> {describe(suggestion)}.{' '}
                {present?.isAlias ? (
                  'It is an alias. Change its target below, or the record of that name.'
                ) : (
                  <Link to="/domains/point" search={search} aria-label={`Point ${host} at ${suggestion.machineName}`}>
                    {present ? 'Move it' : 'Add a record'}
                  </Link>
                )}
              </li>
            );
          })}
        </ul>
      }
    />
  );
}
