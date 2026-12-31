import { useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Alert, Button } from 'antd';
import { outdatedRecordsQuery, updateAddresses } from '../../functions/domains';
import { CopyableAddress } from '../common/CopyableAddress';
import { useChange } from '../common/useChange';

/** After an address changed: every record that still has the earlier one, in all domains, and one button for all. */
export function OutdatedRecords({ machineId }: { machineId?: string }) {
  const { data } = useSuspenseQuery(outdatedRecordsQuery());
  const change = useChange();
  const navigate = useNavigate();
  const records = data.filter((record) => machineId === undefined || record.machineId === machineId);
  if (records.length === 0) return null;
  const update = async () => {
    const wanted = records.map(({ recordId, newAddress }) => ({ recordId, newAddress }));
    const result = await change(() => updateAddresses({ data: { records: wanted } }), 'The job is in the queue');
    if (result) await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
  };
  const count = `${records.length} ${records.length === 1 ? 'record' : 'records'}`;
  return (
    <Alert
      type="warning"
      showIcon
      title={`${count} in DNS still ${records.length === 1 ? 'has' : 'have'} an earlier address of a machine`}
      description={
        <>
          <ul className="mt-0 mb-3 flex list-none flex-col gap-1 p-0">
            {records.map(({ recordId, type, name, machineName, content, newAddress }) => (
              <li key={recordId} className="wrap-anywhere">
                {type} {name}: <CopyableAddress address={content} /> → <CopyableAddress address={newAddress} /> (
                {machineName})
              </li>
            ))}
          </ul>
          <Button size="small" type="primary" onClick={() => void update()}>
            Update {count}
          </Button>
        </>
      }
    />
  );
}
