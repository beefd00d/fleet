import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Spin, Tag, type TagProps } from 'antd';
import type { ReactNode } from 'react';
import { namesPreviewQuery } from '../../functions/dns';
import type { PreviewedRecord, RecordOutcome } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { RecordType } from '../domains/RecordType';

const outcomes: Record<RecordOutcome, { text: string; color: TagProps['color'] }> = {
  create: { text: 'New', color: 'success' },
  change: { text: 'Changed', color: 'processing' },
  remove: { text: 'Removed', color: 'warning' },
  stay: { text: 'Unchanged', color: 'default' },
  conflict: { text: 'Conflict', color: 'error' },
};

interface NamesPreviewProps {
  machineId: string;
  /** Null for the names that a setup makes. */
  newIdentifier: string | null;
  /** What it means for the owner when Fleet can already see that the names cannot be made. */
  consequence: string;
  /** Shown when there is something to change, and nothing is in the way. */
  whenPossible?: string;
}

/** Which records in DNS Fleet will create, change, remove or leave. Never keeps the rest of the page waiting. */
export function NamesPreview({ machineId, newIdentifier, consequence, whenPossible }: NamesPreviewProps) {
  const { data: preview, isError, isFetching, refetch } = useQuery(namesPreviewQuery(machineId, newIdentifier));
  const explain = (text: string) => (
    <>
      <p className="mt-0 mb-2">{text}</p>
      <Button size="small" loading={isFetching} onClick={() => void refetch()}>
        Check again
      </Button>
    </>
  );
  let content: ReactNode;
  if (isError || preview?.state === 'unknown') {
    content = (
      <Alert
        type="warning"
        showIcon
        title={
          <LinkedText
            text={`${preview?.state === 'unknown' ? preview.problem : 'Fleet does not respond'}, so the current DNS records are unknown`}
          />
        }
        description={explain(
          'You can continue. Fleet checks again before it changes anything, and never overwrites a record that it did not create.',
        )}
      />
    );
  } else if (!preview) {
    content = (
      <div className="flex items-center gap-2 text-text-secondary">
        <Spin size="small" /> Checking the current DNS records
      </div>
    );
  } else if (preview.state === 'none') {
    content = (
      <div className="text-text-secondary">
        <LinkedText text={preview.reason} />.
      </div>
    );
  } else if (preview.state === 'refused') {
    content = (
      <Alert type="error" showIcon title={<LinkedText text={preview.problem} />} description={explain(consequence)} />
    );
  } else {
    const isBlocked = preview.records.some(({ outcome }) => outcome === 'conflict');
    const hasChanges = preview.records.some(({ outcome }) => outcome !== 'stay');
    content = (
      <>
        {isBlocked && (
          <Alert
            className="mb-3"
            type="error"
            showIcon
            title="An existing record conflicts, so Fleet changes nothing in DNS"
            description={explain(consequence)}
          />
        )}
        <dl className="m-0 flex flex-col gap-3">
          {preview.records.map((record) => (
            <RecordRow key={`${record.type} ${record.name} ${record.outcome} ${record.present}`} record={record} />
          ))}
        </dl>
        {preview.notes.map((note) => (
          <div key={note} className="mt-3 text-text-secondary">
            <LinkedText text={note} />.
          </div>
        ))}
        {whenPossible && !isBlocked && hasChanges && <div className="mt-3 text-text-secondary">{whenPossible}</div>}
      </>
    );
  }
  return (
    <section aria-label="DNS names" aria-busy={isFetching}>
      {content}
    </section>
  );
}

function RecordRow({ record: { outcome, type, name, present, wanted, explanation } }: { record: PreviewedRecord }) {
  const { text, color } = outcomes[outcome];
  return (
    <div>
      <dt>
        <Tag color={color} className="me-2">
          {text}
        </Tag>
        <span className="break-all">
          <RecordType type={type} /> <strong>{name}</strong>
        </span>
      </dt>
      <dd className="m-0 mt-1">
        <div className="font-mono break-all">
          {outcome === 'change' ? `${present} → ${wanted}` : (present ?? wanted)}
        </div>
        {outcome === 'conflict' && wanted !== null && (
          <div>
            Fleet wants <span className="font-mono break-all">{wanted}</span>
          </div>
        )}
        {explanation && (
          <div className="text-text-secondary">
            <LinkedText text={explanation} />.
          </div>
        )}
      </dd>
    </div>
  );
}
