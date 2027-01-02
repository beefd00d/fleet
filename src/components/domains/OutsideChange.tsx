import { useNavigate } from '@tanstack/react-router';
import { Alert, Button, Space } from 'antd';
import { settleOutsideChange } from '../../functions/domains';
import type { OutsideChoice, ShownRecord } from '../../shared';
import { useChange } from '../common/useChange';
import { FindingText } from './FindingText';
import { RecordType } from './RecordType';
import { RecordValue } from './RecordValue';
import { useConfirmEmail } from './useConfirmEmail';

/** Both values of a record that somebody changed at Porkbun. Fleet does nothing until the owner has chosen. */
export function OutsideChange({ record }: { record: ShownRecord }) {
  const change = useChange();
  const navigate = useNavigate();
  const confirmEmail = useConfirmEmail();
  const { id, type, name, content, prio, outside, owners, finding } = record;
  if (!outside) return null;
  const settle = async (choice: OutsideChoice['choice']) => {
    if (choice === 'restore' && record.isForEmail && !(await confirmEmail())) return;
    const seen =
      outside.state === 'changed'
        ? { type: outside.type, name: outside.name, content: outside.content, prio: outside.prio }
        : null;
    const data = { recordId: id, choice, seen, isEmailConfirmed: record.isForEmail };
    const result = await change(
      () => settleOutsideChange({ data }),
      choice === 'keep' ? 'Kept' : 'The job is in the queue',
    );
    if (result?.jobId) await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
  };
  return (
    <Alert
      className="mt-2"
      type="warning"
      showIcon
      title={`This ${type} record was ${outside.state} outside Fleet`}
      description={
        <>
          <dl className="mt-0 mb-3 flex flex-col gap-1">
            <dt className="text-text-secondary">Saved in Fleet</dt>
            <dd className="m-0">
              <RecordValue type={type} content={content} prio={prio} />
            </dd>
            <dt className="text-text-secondary">Now at Porkbun</dt>
            <dd className="m-0">
              {outside.state === 'deleted' ? (
                'Nothing'
              ) : (
                <>
                  {(outside.name !== name || outside.type !== type) && (
                    <div className="break-all">
                      <RecordType type={outside.type} /> {outside.name}
                    </div>
                  )}
                  <RecordValue type={outside.type} content={outside.content} prio={outside.prio} />
                  {owners.length > 0 && <div>{owners.map(({ machineName }) => machineName).join(', ')}</div>}
                  {finding && (
                    <div>
                      <FindingText finding={finding} />
                    </div>
                  )}
                </>
              )}
            </dd>
          </dl>
          {record.isMachineName && outside.state === 'deleted' && (
            <p className="mt-0">
              This is a machine&apos;s name. If you keep it deleted, the next setup of the machine creates it again.
            </p>
          )}
          <Space wrap>
            <Button size="small" onClick={() => void settle('keep')}>
              Keep Porkbun&apos;s version
            </Button>
            <Button size="small" onClick={() => void settle('restore')}>
              Restore Fleet&apos;s version
            </Button>
          </Space>
        </>
      }
    />
  );
}
