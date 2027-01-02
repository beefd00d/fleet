import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert } from 'antd';
import { serviceHealthQuery } from '../../functions/monitoring';
import { LinkedText } from '../common/LinkedText';

/** Says once for all machines that a service has stopped answering, or why it never has. */
export function OldDataNotice() {
  const { data: services } = useSuspenseQuery(serviceHealthQuery());
  return services
    .filter(
      ({ isEnabled, isSetUp, isOutdated, lastSuccessAt, problem }) =>
        isOutdated || (isEnabled && isSetUp && !lastSuccessAt && problem),
    )
    .map(({ key, label, lastSuccessAt, problem }) => (
      <Alert
        key={key}
        type="warning"
        showIcon
        className="mb-4"
        title={lastSuccessAt ? `Outdated data from ${label}, last read ${lastSuccessAt}` : `${label} cannot be read`}
        description={problem && <LinkedText text={problem} />}
      />
    ));
}
