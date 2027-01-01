import { PageContainer } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Card, Empty, Select, Tabs } from 'antd';
import type { ReactNode } from 'react';
import { domainsQuery } from '../../functions/domains';
import type { DomainRow } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { RecordSuggestions } from '../dokploy/RecordSuggestions';
import { DnsHistory } from './DnsHistory';
import { DomainRows } from './DomainRows';
import { isDomainTab, joinDomains, type DomainTab } from './domainSearch';
import { explainFindings } from './findings';
import { NameList } from './NameList';
import { OtherRecords } from './OtherRecords';
import { OutdatedRecords } from './OutdatedRecords';
import { useDomainReading } from './useDomainReading';

interface DomainsPageProps {
  tab: DomainTab;
  onTab: (tab: DomainTab) => void;
  /** Limits everything on the page to these domains. Empty for all. */
  chosenNames: string[];
  onChoose: (names: string[]) => void;
}

const lastReadingNote = 'The records that are shown are those of the last reading.';
const listNames = (domains: readonly DomainRow[]) => domains.map(({ name }) => name).join(', ');

/** The records of all domains, as they were at the last reading. */
export function DomainsPage({ tab, onTab, chosenNames, onChoose }: DomainsPageProps) {
  const { data: list } = useSuspenseQuery(domainsQuery());
  const { isReading, read, follow } = useDomainReading();
  const isShown = (name: string) => chosenNames.length === 0 || chosenNames.includes(name);
  const domains = list.domains.filter(({ name }) => isShown(name));
  const managed = domains.filter((domain) => domain.managed);
  const unknownNames = chosenNames.filter((chosen) => !list.domains.some(({ name }) => name === chosen));
  const history = list.history.filter(({ domainNames }) => domainNames.some(isShown));
  const chosen = joinDomains(chosenNames);
  const unread = managed.filter(({ readAt, problem }) => readAt === null && problem === null);
  const noDomains =
    list.domains.length > 0
      ? 'Fleet knows none of these domains'
      : list.askedAt === null
        ? 'Fleet has not asked Porkbun yet'
        : list.problem === null
          ? 'The key of Porkbun sees no domain'
          : 'Fleet has no domains yet';
  const nothingManaged = (
    <>
      Fleet manages none of these domains. Turn on <strong>Managed</strong> on the tab{' '}
      <Link to="/domains" search={(present) => ({ ...present, tab: 'domains' })}>
        Domains
      </Link>{' '}
      to see their records.
    </>
  );
  const withRecords = (children: ReactNode) => {
    if (domains.length === 0) return <Empty description={noDomains} />;
    return managed.length === 0 ? nothingManaged : children;
  };
  const tabs: { key: DomainTab; label: string; children: ReactNode }[] = [
    { key: 'names', label: 'Names', children: withRecords(<NameList domains={managed} chosen={chosen} />) },
    {
      key: 'others',
      label: 'Other records',
      children: withRecords(<OtherRecords domains={managed} chosen={chosen} />),
    },
    { key: 'history', label: 'History', children: withRecords(<DnsHistory history={history} chosen={chosen} />) },
    {
      key: 'domains',
      label: 'Domains',
      children:
        domains.length === 0 ? <Empty description={noDomains} /> : <DomainRows domains={domains} onReading={follow} />,
    },
  ];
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
        <Select
          mode="multiple"
          aria-label="Show only these domains"
          placeholder="All domains"
          className="w-full max-w-2xl"
          allowClear
          value={chosenNames}
          onChange={onChoose}
          options={list.domains.map(({ name }) => ({ value: name, label: name }))}
        />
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
        {list.problem && (
          <Alert
            type="error"
            showIcon
            title={<LinkedText text={`The domains could not be read: ${list.problem}`} />}
            description={managed.some(({ readAt }) => readAt !== null) && lastReadingNote}
          />
        )}
        {unknownNames.length > 0 && (
          <Alert type="warning" showIcon title={`Fleet knows no such domain: ${unknownNames.join(', ')}`} />
        )}
        {managed.length > 0 && managed.length < domains.length && (
          <div className="text-text-secondary">
            Records of {managed.length} of {domains.length} domains. Fleet does not manage the others, which are on the
            tab{' '}
            <Link to="/domains" search={(present) => ({ ...present, tab: 'domains' })}>
              Domains
            </Link>
            .
          </div>
        )}
        {unread.length > 0 && (
          <Alert type="info" showIcon title={`Fleet has not read the records of these yet: ${listNames(unread)}`} />
        )}
        <DomainProblems domains={managed} />
        <OutdatedRecords isShown={({ domainName }) => isShown(domainName)} />
        <RecordSuggestions isShown={({ domainName }) => isShown(domainName)} chosen={chosen} />
        {explainFindings({
          names: managed.flatMap(({ names }) => names),
          others: managed.flatMap(({ others }) => others),
        }).map((text) => (
          <Alert key={text} type="warning" showIcon title={text} />
        ))}
        <Card size="small">
          <Tabs activeKey={tab} onChange={(key) => isDomainTab(key) && onTab(key)} items={tabs} />
        </Card>
      </div>
    </PageContainer>
  );
}

/** What makes the records of a domain old or useless. Each is said once, with the domains that have it. */
function DomainProblems({ domains }: { domains: readonly DomainRow[] }) {
  const problems = [...new Set(domains.flatMap(({ problem }) => problem ?? []))];
  const elsewhere = domains.filter(({ areNameserversOk }) => areNameserversOk === false);
  return (
    <>
      {problems.map((problem) => {
        const affected = domains.filter((domain) => domain.problem === problem);
        return (
          <Alert
            key={problem}
            type="error"
            showIcon
            title={<LinkedText text={`${listNames(affected)}: ${problem}`} />}
            description={
              affected.some(({ readAt }) => readAt !== null) ? lastReadingNote : 'Fleet has not read the records yet.'
            }
          />
        );
      })}
      {elsewhere.length > 0 && (
        <Alert
          type="error"
          showIcon
          title={`Not on the nameservers of Porkbun: ${listNames(elsewhere)}`}
          description="Visitors get their answers from somewhere else, so changes here have no effect."
        />
      )}
    </>
  );
}
