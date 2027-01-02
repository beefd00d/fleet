import { useNavigate } from '@tanstack/react-router';
import { Button, Empty, Pagination, Popconfirm, Tag } from 'antd';
import { useState } from 'react';
import { undoSave } from '../../functions/domains';
import { shownChangesOfDomain, type DnsSave } from '../../shared';
import { CopyableAddress } from '../common/CopyableAddress';
import { useChange } from '../common/useChange';
import { RecordType } from './RecordType';
import { SearchBox } from './SearchBox';
import { searchHistory } from './searchRecords';
import { usePages } from './usePages';
import { useConfirmEmail } from './useConfirmEmail';

/** Every change to the records, with what was there before. */
export function DnsHistory({ history, chosen }: { history: readonly DnsSave[]; chosen: string | undefined }) {
  const [search, setSearch] = useState('');
  const found = searchHistory(history, search);
  const { pickPage, pagination } = usePages(found.length, `${chosen ?? ''} ${search}`);
  return (
    <>
      <div className="mb-2">
        <SearchBox label="Search changes" value={search} onChange={setSearch} />
      </div>
      {found.length === 0 ? (
        <Empty
          description={
            history.length === 0 ? 'Fleet has not changed anything here yet' : 'No changes match this search'
          }
        />
      ) : (
        <ul aria-label="History" className="m-0 list-none p-0">
          {pickPage(found).map((save) => (
            <SaveItem key={save.key} save={save} />
          ))}
        </ul>
      )}
      <Pagination {...pagination} className="mt-2" align="end" />
      {history.length > 0 && (
        <div className="mt-2 text-text-secondary">
          If a domain has more than {shownChangesOfDomain} changes, older ones may not be shown here.
        </div>
      )}
    </>
  );
}

function SaveItem({ save }: { save: DnsSave }) {
  const { saveId, reason, actor, changedAt, changes, undoProblem, isForEmail } = save;
  return (
    <li className="border-0 border-t border-solid border-border py-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="wrap-anywhere">{reason}</div>
          <div className="text-text-secondary">
            {changedAt}, {actor}
          </div>
        </div>
        {saveId && undoProblem === null && <UndoButton saveId={saveId} isForEmail={isForEmail} />}
      </div>
      <ul className="m-0 mt-2 flex list-none flex-col gap-1 p-0">
        {changes.map(({ key, type, name, formerName, before, after, ttls, result }) => (
          <li key={key} className="wrap-anywhere">
            <RecordType type={type} /> {name}
            {formerName && `, before ${formerName}`}: <HistoryValue type={type} value={before} ttl={ttls?.before} /> →{' '}
            <HistoryValue type={type} value={after} ttl={ttls?.after} />
            {result === 'failed' && <Tag className="ml-2">Not applied</Tag>}
            {result === 'pending' && (
              <Tag className="ml-2" color="warning">
                Unknown whether this was applied
              </Tag>
            )}
          </li>
        ))}
      </ul>
      {undoProblem && <div className="mt-1 text-text-secondary">Cannot be undone: {undoProblem}.</div>}
    </li>
  );
}

/** `ttl` only when it is another one on the other side. */
function HistoryValue({ type, value, ttl }: { type: string; value: string | null; ttl: number | undefined }) {
  if (value === null) return 'none';
  return (
    <>
      {type === 'A' || type === 'AAAA' ? <CopyableAddress address={value} /> : value}
      {ttl !== undefined && ` (TTL ${ttl})`}
    </>
  );
}

function UndoButton({ saveId, isForEmail }: { saveId: string; isForEmail: boolean }) {
  const change = useChange();
  const navigate = useNavigate();
  const confirmEmail = useConfirmEmail();
  const undo = async () => {
    if (isForEmail && !(await confirmEmail())) return;
    const data = { saveId, isEmailConfirmed: isForEmail };
    const result = await change(() => undoSave({ data }), 'The job is in the queue');
    if (result) await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
  };
  return (
    <Popconfirm title="Restore the previous records?" okText="Undo" onConfirm={() => void undo()}>
      <Button size="small">Undo</Button>
    </Popconfirm>
  );
}
