import { useNavigate } from '@tanstack/react-router';
import { Button, Popconfirm } from 'antd';
import { undoSave } from '../../functions/domains';
import type { Move } from '../../shared';
import { useChange } from '../common/useChange';

/** Undoes a move in one step. */
export function PointBackButton({ move: { name, saveId, machineName } }: { move: Move }) {
  const change = useChange();
  const navigate = useNavigate();
  const pointBack = async () => {
    const result = await change(
      () => undoSave({ data: { saveId, isEmailConfirmed: false } }),
      'The job is in the queue',
    );
    if (result) await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
  };
  return (
    <Popconfirm
      title={`Point ${name} back at ${machineName}?`}
      description="Visitors go there again. Anything that was saved on the new machine in the meantime is not copied back."
      okText="Point back"
      onConfirm={() => void pointBack()}
      styles={{ root: { maxWidth: 360 } }}
    >
      <Button size="small">Point back</Button>
    </Popconfirm>
  );
}
