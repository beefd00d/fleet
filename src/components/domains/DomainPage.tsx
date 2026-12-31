import { PageContainer } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Card, Empty } from 'antd';
import { domainQuery } from '../../functions/domains';
import { DnsHistory } from './DnsHistory';
import { explainFindings } from './findings';
import { NameItem } from './NameItem';
import { OtherRecordForm } from './OtherRecordForm';
import { OtherRecordItem } from './OtherRecordItem';
import { OutdatedRecords } from './OutdatedRecords';
import { useDomainReading } from './useDomainReading';

/** The records of one domain, as they were at the last reading. */
export function DomainPage({ name }: { name: string }) {
  const { data: domain } = useSuspenseQuery(domainQuery(name));
  const { isReading, read } = useDomainReading();
  if (!domain) return null;
  const { managed, readAt, problem, readingProblem, areNameserversOk, names, others, history, hasKeys } = domain;
  return (
    <PageContainer
      title={<span className="break-all">{name}</span>}
      content={
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          <Link to="/domains">All domains</Link>
          <span className="text-text-secondary">{readAt ? `Read on ${readAt}` : 'Not read yet'}</span>
        </div>
      }
      extra={
        managed &&
        hasKeys && (
          <Button loading={isReading} onClick={() => void read()}>
            Read now
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-4">
        {readingProblem && (
          <Alert
            type="error"
            showIcon
            title={`The domains could not be read: ${readingProblem}`}
            description={readAt && `The records are those of ${readAt}.`}
          />
        )}
        {problem && (
          <Alert type="error" showIcon title={problem} description={readAt && `The records are those of ${readAt}.`} />
        )}
        {managed && areNameserversOk === false && (
          <Alert
            type="error"
            showIcon
            title="This domain does not use the nameservers of Porkbun"
            description="Visitors get their answers from somewhere else, so changes here have no effect."
          />
        )}
        {managed && areNameserversOk === null && readAt && (
          <Alert type="info" showIcon title="Fleet does not know whether this domain uses the nameservers of Porkbun" />
        )}
        {managed ? (
          <>
            <OutdatedRecords />
            {explainFindings(domain).map((text) => (
              <Alert key={text} type="warning" showIcon title={text} />
            ))}
            <Card
              size="small"
              title="Names"
              extra={
                <Link to="/domains/$name/point" params={{ name }}>
                  Point a name at a machine
                </Link>
              }
            >
              {names.length === 0 ? (
                <Empty description="No name points at an address yet" />
              ) : (
                <ul aria-label="Names" className="m-0 flex list-none flex-col gap-2 p-0">
                  {names.map((entry) => (
                    <NameItem key={entry.key} domainName={name} entry={entry} />
                  ))}
                </ul>
              )}
            </Card>
            <Card size="small" title="Other records" extra={<OtherRecordForm domain={domain} record={null} />}>
              {others.length === 0 ? (
                <Empty description="No other records" />
              ) : (
                <ul aria-label="Other records" className="m-0 flex list-none flex-col gap-2 p-0">
                  {others.map((record) => (
                    <OtherRecordItem key={record.id} domain={domain} record={record} />
                  ))}
                </ul>
              )}
            </Card>
            {history.length > 0 && (
              <Card size="small" title="History">
                <DnsHistory history={history} />
              </Card>
            )}
          </>
        ) : (
          <Alert
            type="info"
            showIcon
            title="Fleet does not manage this domain"
            description={
              <>
                It does not read its records and never changes one. Turn on <strong>Managed</strong> on the page{' '}
                <Link to="/domains">Domains</Link> to see them here.
              </>
            }
          />
        )}
      </div>
    </PageContainer>
  );
}
