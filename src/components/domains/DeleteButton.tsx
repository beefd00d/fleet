import { useNavigate } from '@tanstack/react-router';
import { App, Button } from 'antd';
import { deleteRecords } from '../../functions/domains';
import type { ShownRecord } from '../../shared';
import { useChange } from '../common/useChange';
import { seenRecordOf } from './recordText';
import { useConfirmEmail } from './useConfirmEmail';

interface Entry {
  name: string;
  records: ShownRecord[];
}

/** Deletes the records of one entry. The history can bring them back. */
export function useDeleteRecords({ name, records }: Entry) {
  const { modal } = App.useApp();
  const change = useChange();
  const navigate = useNavigate();
  const confirmEmail = useConfirmEmail();
  return async () => {
    const types = records.map(({ type }) => type).join(' and ');
    const values = records.map(({ content }) => content).join(' and ');
    const isConfirmed = await modal.confirm({
      title: `Delete ${types} of ${name}?`,
      content: `Its value is ${values}. It is deleted in DNS. ${
        records.some(({ owner }) => owner === 'external')
          ? 'The tab History keeps the value, but cannot put it back while the name has another address.'
          : 'You can undo that in the tab History.'
      }`,
      okText: 'Delete',
      okButtonProps: { danger: true },
    });
    if (!isConfirmed) return;
    const isEmailConfirmed = records.some(({ isForEmail }) => isForEmail);
    if (isEmailConfirmed && !(await confirmEmail())) return;
    const data = { records: records.map(seenRecordOf), isEmailConfirmed };
    const result = await change(() => deleteRecords({ data }), 'The job is in the queue');
    if (result) await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
  };
}

/** `label` tells several of these beside one name apart for a screen reader. */
export function DeleteButton({ label, ...entry }: Entry & { label?: string }) {
  const remove = useDeleteRecords(entry);
  return (
    <Button size="small" aria-label={label} onClick={() => void remove()}>
      Delete
    </Button>
  );
}
