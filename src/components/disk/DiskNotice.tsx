import { useQuery } from '@tanstack/react-query';
import { Alert } from 'antd';
import { diskStateQuery } from '../../functions/disk';

/** On every page. Shows nothing while there is enough space. */
export function DiskNotice() {
  const { data: state } = useQuery(diskStateQuery());
  if (state === 'full') {
    return (
      <Alert
        className="mb-4"
        type="error"
        showIcon
        title="The disk of the Fleet host is full"
        description="You can read everything, but Fleet cannot save changes, make backups or update itself. It resumes automatically once there is space."
      />
    );
  }
  return state === 'nearly_full' ? (
    <Alert
      className="mb-4"
      type="warning"
      showIcon
      title="The disk of the Fleet host is nearly full"
      description="Free up some space there. If it fills up, updates and backups of Fleet stop first, and then no change can be saved."
    />
  ) : null;
}
