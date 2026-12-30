import { Badge, type BadgeProps } from 'antd';
import type { ShownStatus } from '../../server/machines/health';
import { healthStatusLabels, machineLifecycleLabels } from '../../shared';

const badges: Record<ShownStatus, BadgeProps['status']> = {
  at_risk: 'error',
  down: 'error',
  warning: 'warning',
  unknown: 'default',
  healthy: 'success',
  unassigned: 'default',
  awaiting_ip: 'processing',
  draft: 'default',
  bootstrapping: 'processing',
  failed: 'error',
  retired: 'default',
};

export const statusLabels: Record<ShownStatus, string> = { ...machineLifecycleLabels, ...healthStatusLabels };

/** Always in words. The color is only a help. */
export function StatusText({ status }: { status: ShownStatus }) {
  return <Badge status={badges[status]} text={statusLabels[status]} />;
}
