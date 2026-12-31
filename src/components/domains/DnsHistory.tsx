import { useNavigate } from '@tanstack/react-router';
import { Button, Popconfirm, Tag } from 'antd';
import { undoSave } from '../../functions/domains';
import type { DnsSave } from '../../shared';
import { CopyableAddress } from '../common/CopyableAddress';
import { useChange } from '../common/useChange';
import { useConfirmEmail } from './useConfirmEmail';

/** Every change to the records of a domain, with what was there before. */
export function DnsHistory({ history }: { history: DnsSave[] }) {
  return (
    <ul aria-label="History" className="m-0 flex list-none flex-col gap-2 p-0">
      {history.map((save) => (
        <SaveItem key={save.key} save={save} />
      ))}
    </ul>
  );
}

function SaveItem({ save }: { save: DnsSave }) {
  const { saveId, reason, actor, changedAt, changes, undoProblem, isForEmail } = save;
  return (
    <li className="rounded-lg border border-border p-3">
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
        {changes.map(({ key, type, name, before, after, result }) => (
          <li key={key} className="wrap-anywhere">
            {type} {name}: <HistoryValue type={type} value={before} /> → <HistoryValue type={type} value={after} />
            {result === 'failed' && <Tag className="ml-2">Not made</Tag>}
            {result === 'pending' && (
              <Tag className="ml-2" color="warning">
                Unknown whether it was made
              </Tag>
            )}
          </li>
        ))}
      </ul>
      {undoProblem && <div className="mt-1 text-text-secondary">Cannot be undone: {undoProblem}.</div>}
    </li>
  );
}

function HistoryValue({ type, value }: { type: string; value: string | null }) {
  if (value === null) return 'none';
  return type === 'A' || type === 'AAAA' ? <CopyableAddress address={value} /> : value;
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
    <Popconfirm title="Put back what was there before?" okText="Undo" onConfirm={() => void undo()}>
      <Button size="small">Undo</Button>
    </Popconfirm>
  );
}
