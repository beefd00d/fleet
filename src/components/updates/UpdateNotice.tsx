import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert } from 'antd';
import { updateStateQuery } from '../../functions/updates';

/** For the dashboard. Shows nothing when there is no newer version. */
export function UpdateNotice() {
  const { data: state } = useQuery(updateStateQuery());
  const [newest] = state?.newerReleases ?? [];
  return newest ? (
    <Alert
      className="mb-4"
      type="info"
      showIcon
      title={`Fleet ${newest.version} is available`}
      action={<Link to="/settings/updates">See what changed</Link>}
    />
  ) : null;
}
