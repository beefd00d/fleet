import { Badge, type BadgeProps } from 'antd';
import type { LiveState, ShownService } from '../../shared';
import { TimedValue } from '../common/TimedValue';
import { stateLabels } from './serviceFilters';

const badges: Record<LiveState, BadgeProps['status']> = {
  running: 'success',
  partly: 'warning',
  stopped: 'error',
  unknown: 'default',
};

/** Always in words. The color is only a help. */
export function ServiceState({ service }: { service: Pick<ShownService, 'state' | 'seenAt' | 'containers'> }) {
  const { state, seenAt, containers } = service;
  const count = state === 'partly' && containers ? ` (${containers.running} of ${containers.total})` : '';
  const text = `${stateLabels[state]}${count}`;
  return (
    <Badge status={badges[state]} text={seenAt ? <TimedValue timeText={`Seen ${seenAt}`}>{text}</TimedValue> : text} />
  );
}
