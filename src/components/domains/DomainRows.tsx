import { Link } from '@tanstack/react-router';
import { App, Empty, Switch, Tag } from 'antd';
import { saveManaged } from '../../functions/domains';
import { needsLook, type DomainRow } from '../../shared';
import { useChange } from '../common/useChange';

interface DomainRowsProps {
  domains: readonly DomainRow[];
  wasAsked: boolean;
  onReading: (jobId: string) => void;
}

/** Every domain that the key of Porkbun can see. **Managed** is the one place that lets Fleet change a domain. */
export function DomainRows({ domains, wasAsked, onReading }: DomainRowsProps) {
  if (domains.length === 0) {
    return (
      <Empty description={wasAsked ? 'The key of Porkbun sees no such domain' : 'Fleet has not asked Porkbun yet'} />
    );
  }
  return (
    <ul aria-label="Domains" className="m-0 list-none p-0">
      {domains.map((domain) => (
        <DomainItem key={domain.id} domain={domain} onReading={onReading} />
      ))}
    </ul>
  );
}

function DomainItem({ domain, onReading }: { domain: DomainRow; onReading: (jobId: string) => void }) {
  const change = useChange();
  const { modal } = App.useApp();
  const { id, name, isBase, managed, areNameserversOk, readAt, recordCount, findingCount, problem } = domain;
  const isOnlyInOthers = domain.others.some(needsLook) && !domain.names.some(needsLook);
  const setManaged = async (isOn: boolean) => {
    if (!isOn) {
      const isConfirmed = await modal.confirm({
        title: `Stop managing ${name}?`,
        content: `Fleet stops reading and changing its records. They stay in DNS as they are.${
          isBase ? ' New machines then get no names in DNS.' : ''
        }`,
        okText: 'Stop managing',
      });
      if (!isConfirmed) return;
    }
    const result = await change(() => saveManaged({ data: { domainId: id, managed: isOn } }), 'Saved');
    if (result?.jobId) onReading(result.jobId);
  };
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-0 border-t border-solid border-border py-2 first:border-t-0">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <Link to="/domains" search={{ domains: name }} className="font-semibold break-all">
            {name}
          </Link>
          {isBase && <Tag color="blue">Names of machines</Tag>}
          {areNameserversOk === false && <Tag color="error">Other nameservers</Tag>}
          {managed && areNameserversOk === null && readAt && <Tag>Nameservers not checked</Tag>}
          {findingCount > 0 && (
            <Link to="/domains" search={{ domains: name, tab: isOnlyInOthers ? 'others' : 'names' }}>
              <Tag color="warning">{findingCount} to look at</Tag>
            </Link>
          )}
        </div>
        <div className="text-text-secondary">
          {managed
            ? readAt
              ? `${recordCount} ${recordCount === 1 ? 'record' : 'records'}, read on ${readAt}`
              : 'Not read yet'
            : 'Fleet does not read or change its records'}
        </div>
        {problem && <div>{problem}.</div>}
      </div>
      <label className="flex items-center gap-2">
        Managed
        <Switch checked={managed} aria-label={`Manage ${name}`} onChange={(isOn) => void setManaged(isOn)} />
      </label>
    </li>
  );
}
