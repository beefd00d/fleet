import { Button, Popconfirm } from 'antd';
import { takeOverRecords } from '../../functions/domains';
import { useChange } from '../common/useChange';

/** Lets Fleet change records that were made elsewhere. */
export function TakeOverButton({ recordIds, name }: { recordIds: string[]; name: string }) {
  const change = useChange();
  return (
    <Popconfirm
      title={`Manage ${name} in Fleet?`}
      description="Nothing changes in DNS. From then on, you can edit it here."
      okText="Manage"
      onConfirm={() => void change(() => takeOverRecords({ data: { recordIds } }), 'Fleet now manages it')}
    >
      <Button size="small">Manage in Fleet</Button>
    </Popconfirm>
  );
}
