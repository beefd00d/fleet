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
  offline: 'default',
};

export const statusLabels: Record<ShownStatus, string> = {
  ...machineLifecycleLabels,
  ...healthStatusLabels,
  offline: 'Offline',
};

/** A machine at risk can be down too, and the owner has to see both. */
export const listStatusLabels = ({ status, isDown }: { status: ShownStatus; isDown: boolean }): string[] => [
  statusLabels[status],
  ...(isDown && status !== 'down' ? [statusLabels.down] : []),
];

/** What needs the owner first. */
export const statusOrder = Object.keys(badges) as ShownStatus[];

/** Always in words. The color is only a help. */
export function StatusText({ status, isDown }: { status: ShownStatus; isDown: boolean }) {
  return <Badge status={badges[status]} text={listStatusLabels({ status, isDown }).join(', ')} />;
}
