import { WarningOutlined } from '@ant-design/icons';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Card, Collapse, Dropdown, Popconfirm, Space, Tag } from 'antd';
import { pauseMonitorAlerts, removeMonitor, turnMonitor } from '../../functions/uptime';
import {
  addressFamilyLabels,
  describeInterval,
  describeMonitorTarget,
  type ShownFamily,
  type ShownIncident,
  type ShownMonitor,
  wordOutage,
} from '../../shared';
import { useChange } from '../common/useChange';
import { dayLabels, pauseChoices, placeLooks, stateLooks } from './uptimeText';

interface MonitorCardProps {
  monitor: ShownMonitor;
  isMachineShown: boolean;
  onEdit: () => void;
}

/** One monitor: how it is, from where, how often it was up, and what to do with it. */
export function MonitorCard({ monitor, isMachineShown, onEdit }: MonitorCardProps) {
  const { id, name, machine, enabled, pause, isPausedByOwner, settings, families, incidents } = monitor;
  const change = useChange();
  const pauseFor = (hours: number | null) =>
    void change(
      () => pauseMonitorAlerts({ data: { monitorId: id, machineId: null, hours } }),
      hours === null ? 'The alerts are on again' : 'The alerts are paused',
    );
  return (
    <Card
      size="small"
      title={<span className="break-words whitespace-normal">{name}</span>}
      role="region"
      aria-label={name}
    >
      <div className="flex flex-col gap-3">
        <div className="break-words text-text-secondary">
          {describeMonitorTarget(settings)}. {settings.reach === 'tailnet' ? 'In your tailnet' : 'On the internet'}.{' '}
          {describeInterval(settings.intervalSeconds)}.
          {isMachineShown && machine && (
            <>
              {' '}
              On{' '}
              <Link to="/machines/$machineId" params={{ machineId: machine.id }}>
                {machine.name}
              </Link>
              .
            </>
          )}
        </div>
        {pause && <Alert type="info" showIcon title={pause} />}
        {!enabled && <div>This monitor is off.</div>}
        {enabled && families.length === 0 && <div>Not checked yet.</div>}
        {families.map((family) => (
          <Family key={family.family} family={family} words={wordOutage(settings)} />
        ))}
        {incidents.length > 0 && (
          <Collapse
            size="small"
            items={[
              {
                key: 'incidents',
                label: `Past incidents (${incidents.length})`,
                children: <Incidents incidents={incidents} lasted={wordOutage(settings).lasted} />,
              },
            ]}
          />
        )}
        <Space wrap>
          <Button onClick={onEdit}>Edit</Button>
          {enabled &&
            (isPausedByOwner ? (
              <Button onClick={() => pauseFor(null)}>Turn alerts on</Button>
            ) : (
              <Dropdown trigger={['click']} menu={{ items: pauseChoices, onClick: ({ key }) => pauseFor(Number(key)) }}>
                <Button>Pause alerts</Button>
              </Dropdown>
            ))}
          <Button
            onClick={() =>
              void change(
                () => turnMonitor({ data: { monitorId: id, enabled: !enabled } }),
                enabled ? 'The monitor is off' : 'The monitor is on',
              )
            }
          >
            {enabled ? 'Turn off' : 'Turn on'}
          </Button>
          <Popconfirm
            title="Delete this monitor?"
            description="Its results and incidents are deleted too."
            okText="Delete"
            onConfirm={() => void change(() => removeMonitor({ data: { monitorId: id } }), 'The monitor is deleted')}
          >
            <Button danger>Delete</Button>
          </Popconfirm>
        </Space>
      </div>
    </Card>
  );
}

function Family({
  family: { family, state, since, checkedAt, isConfirming, places, uptime, certificate },
  words,
}: {
  family: ShownFamily;
  words: ReturnType<typeof wordOutage>;
}) {
  const look = state === 'down' ? { ...stateLooks.down, label: words.label } : stateLooks[state ?? 'unknown'];
  return (
    <section aria-label={addressFamilyLabels[family]} className="flex flex-col gap-2">
      <div>
        <strong>{addressFamilyLabels[family]}</strong> <Tag color={look.color}>{look.label}</Tag>
        <span className="text-text-secondary">
          since {since}, checked {checkedAt}
        </span>
      </div>
      {isConfirming && <div>It failed just now. Fleet looks again before it says that it {words.is}.</div>}
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {places.map(({ name, state: placeState, text, responseMs, averageMs }) => (
          <li key={name} className="break-words">
            <Tag color={placeLooks[placeState].color}>{placeLooks[placeState].label}</Tag>
            {name}: {text}
            {responseMs !== null && `, in ${responseMs} ms`}
            {averageMs !== null && ` (${averageMs} ms over 24 hours)`}
          </li>
        ))}
      </ul>
      <dl className="m-0 flex flex-wrap gap-x-6 gap-y-1">
        {uptime.map(({ days, upPercent, unknownPercent }) => (
          <div key={days}>
            <dt className="text-text-secondary">{dayLabels[days]}</dt>
            <dd className="m-0">
              {upPercent ?? 'No results'}
              {unknownPercent && <span className="text-text-secondary"> ({unknownPercent} unknown, left out)</span>}
            </dd>
          </div>
        ))}
      </dl>
      {certificate && (
        <div className={certificate.isSoon ? undefined : 'text-text-secondary'}>
          {certificate.isSoon && <WarningOutlined className="text-warning" aria-label="Warning" />} Certificate valid
          until {certificate.expiresAt}
          {certificate.isSoon && '. Renew it soon'}
        </div>
      )}
    </section>
  );
}

const Incidents = ({ incidents, lasted }: { incidents: ShownIncident[]; lasted: string }) => (
  <ul className="m-0 flex list-none flex-col gap-2 p-0">
    {incidents.map(({ id, family, startedAt, endedAt, duration, places, cause }) => (
      <li key={id} className="break-words">
        {startedAt}, {endedAt ? `${lasted} for ${duration}` : `still ${lasted}, for ${duration}`} over{' '}
        {addressFamilyLabels[family]}
        <div className="text-text-secondary">
          {cause ?? 'No answer'}, from {places.join(', ')}
        </div>
      </li>
    ))}
  </ul>
);
