import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Dropdown, Empty, Space } from 'antd';
import { useState } from 'react';
import { pauseMonitorAlerts, uptimeQuery } from '../../functions/uptime';
import type { MonitorSettings, ShownMonitor } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';
import { MonitorCard } from './MonitorCard';
import { MonitorForm } from './MonitorForm';
import { pauseChoices } from './uptimeText';

interface UptimeViewProps {
  /** Null for the monitors of all machines. */
  machineId: string | null;
}

const order = { down: 0, partial: 1, unknown: 2, up: 3 } as const;
/** The worst first, and those that are off last. */
const rankOf = ({ enabled, families }: ShownMonitor) =>
  enabled ? Math.min(order.up, ...families.map(({ state }) => order[state ?? 'unknown'])) : order.up + 1;

/** All monitors, or those of one machine, with what to do about them. */
export function UptimeView({ machineId }: UptimeViewProps) {
  const {
    data: { monitors, hasHeartbeat, isScheduleOn, problem, isCentralRegistered },
  } = useSuspenseQuery(uptimeQuery(machineId));
  const [edited, setEdited] = useState<MonitorSettings | 'new' | null>(null);
  const change = useChange();
  const sorted = monitors.toSorted((first, second) => rankOf(first) - rankOf(second));
  const isPaused = monitors.length > 0 && monitors.every(({ isPausedByOwner }) => isPausedByOwner);
  const pause = (hours: number | null) =>
    void change(
      () => pauseMonitorAlerts({ data: { monitorId: null, machineId, hours } }),
      hours === null ? 'The alerts are on again' : 'The alerts are paused',
    );
  return (
    <div className="flex flex-col gap-4">
      {!hasHeartbeat && (
        <Alert
          type="warning"
          showIcon
          title="Nobody tells you when Fleet itself is down"
          description={
            <>
              Set up the heartbeat first, in <Link to="/settings/integrations">Settings &gt; Integrations</Link>.{' '}
              <GuideLink to={guideLinks.heartbeat}>How it works</GuideLink>
            </>
          }
        />
      )}
      {!isScheduleOn && (
        <Alert
          type="warning"
          showIcon
          title={
            <>
              Nothing is checked, because the schedule is off. Turn it on in{' '}
              <Link to="/settings/schedules">Settings &gt; Schedules</Link>
            </>
          }
        />
      )}
      {monitors.length > 0 && problem && <Alert type="error" showIcon title={<LinkedText text={problem} />} />}
      {!isCentralRegistered && (
        <Alert
          type="info"
          showIcon
          title={
            <>
              Register the machine that Fleet runs on first, in <Link to="/settings/setup">Settings &gt; Setup</Link>
            </>
          }
        />
      )}
      <Space wrap>
        <Button type="primary" disabled={!isCentralRegistered} onClick={() => setEdited('new')}>
          Add monitor
        </Button>
        {machineId !== null && monitors.length > 0 && !isPaused && (
          <Dropdown trigger={['click']} menu={{ items: pauseChoices, onClick: ({ key }) => pause(Number(key)) }}>
            <Button>Pause alerts for this machine</Button>
          </Dropdown>
        )}
        {machineId !== null && isPaused && <Button onClick={() => pause(null)}>Turn alerts on for this machine</Button>}
      </Space>
      {monitors.length === 0 && (
        <Empty description={machineId === null ? 'No monitors yet' : 'This machine has no monitors yet'} />
      )}
      {sorted.map((monitor) => (
        <MonitorCard
          key={monitor.id}
          monitor={monitor}
          isMachineShown={machineId === null}
          onEdit={() => setEdited(monitor.settings)}
        />
      ))}
      {edited !== null && (
        <MonitorForm
          key={edited === 'new' ? 'new' : edited.monitorId}
          edited={edited === 'new' ? null : edited}
          machineId={machineId}
          onClose={() => setEdited(null)}
        />
      )}
    </div>
  );
}
