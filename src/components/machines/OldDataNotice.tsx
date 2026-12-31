import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert } from 'antd';
import { serviceHealthQuery } from '../../functions/monitoring';

/** Says once for all machines that a service has stopped answering. Not for one that never has. */
export function OldDataNotice() {
  const { data: services } = useSuspenseQuery(serviceHealthQuery());
  return services
    .filter(({ isOutdated }) => isOutdated)
    .map(({ key, label, lastSuccessAt, problem }) => (
      <Alert
        key={key}
        type="warning"
        showIcon
        className="mb-4"
        title={`Old data from ${label}, last read ${lastSuccessAt}`}
        description={problem}
      />
    ));
}
