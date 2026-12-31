import { PageContainer } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, App, Button, Card, Empty, Switch, Tag } from 'antd';
import { domainsQuery, saveManaged } from '../../functions/domains';
import type { DomainRow } from '../../shared';
import { useChange } from '../common/useChange';
import { OutdatedRecords } from './OutdatedRecords';
import { useDomainReading } from './useDomainReading';

/** Every domain that the key of Porkbun can see. **Managed** is the one place that lets Fleet change a domain. */
export function DomainListPage() {
  const { data: list } = useSuspenseQuery(domainsQuery());
  const { isReading, read, follow } = useDomainReading();
  return (
    <PageContainer
      title="Domains"
      content={list.askedAt && <span className="text-text-secondary">Fleet last asked Porkbun on {list.askedAt}</span>}
      extra={
        list.keys === 'set' && (
          <Button loading={isReading} onClick={() => void read()}>
            Read now
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-4">
        {list.keys !== 'set' && (
          <Alert
            type="warning"
            showIcon
            title={list.keys === 'missing' ? 'Porkbun is not set up' : 'The keys of Porkbun cannot be opened'}
            description={
              <>
                Fleet needs its keys to see your domains. Enter them in{' '}
                <Link to="/settings/integrations">Settings &gt; Integrations</Link>.
              </>
            }
          />
        )}
        {list.problem && <Alert type="error" showIcon title={`The domains could not be read: ${list.problem}`} />}
        <OutdatedRecords />
        <Card size="small">
          {list.domains.length === 0 ? (
            <Empty
              description={list.askedAt ? 'The key of Porkbun sees no domain' : 'Fleet has not asked Porkbun yet'}
            />
          ) : (
            <ul aria-label="Domains" className="m-0 flex list-none flex-col gap-2 p-0">
              {list.domains.map((domain) => (
                <DomainItem key={domain.id} domain={domain} onReading={follow} />
              ))}
            </ul>
          )}
        </Card>
      </div>
    </PageContainer>
  );
}

function DomainItem({ domain, onReading }: { domain: DomainRow; onReading: (jobId: string) => void }) {
  const change = useChange();
  const { modal } = App.useApp();
  const { id, name, isBase, managed, areNameserversOk, readAt, recordCount, findingCount, problem } = domain;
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
    <li className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <Link to="/domains/$name" params={{ name }} className="font-semibold break-all">
            {name}
          </Link>
          {isBase && <Tag color="blue">Names of machines</Tag>}
          {areNameserversOk === false && <Tag color="error">Other nameservers</Tag>}
          {findingCount > 0 && <Tag color="warning">{findingCount} to look at</Tag>}
        </div>
        <div className="mt-1 text-text-secondary">
          {managed
            ? readAt
              ? `${recordCount} ${recordCount === 1 ? 'record' : 'records'}, read on ${readAt}`
              : 'Not read yet'
            : 'Fleet does not read or change its records'}
        </div>
        {problem && <div className="mt-1">{problem}.</div>}
      </div>
      <label className="flex items-center gap-2">
        Managed
        <Switch checked={managed} aria-label={`Manage ${name}`} onChange={(isOn) => void setManaged(isOn)} />
      </label>
    </li>
  );
}
