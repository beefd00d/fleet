import { useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Alert, Button, Table, Tag } from 'antd';
import { useState } from 'react';
import { pulseUsageQuery, startPulseInstallation } from '../../functions/pulse';
import type { PulseUsage } from '../../server/machines/pulseUsage';
import { trafficCountingLabels } from '../../shared';
import { Command } from '../common/Command';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { formatTerabytes, unknownText } from './machineText';

const bytesPerGigabyte = 1024 ** 3;
const hundredPercent = 100;
const installerCommand = './bootstrap/install.sh --pulse root@<address of the Fleet host>';

const usedText = (used: number | null, total: number | null) => {
  const size = (bytes: number) => (bytes / bytesPerGigabyte).toFixed(1);
  if (used === null) return total === null ? unknownText : `${unknownText}, of ${size(total)} GB`;
  if (!total) return `${size(used)} GB`;
  return `${size(used)} of ${size(total)} GB (${Math.floor((used * hundredPercent) / total)}%)`;
};

/** How busy the machine is now, what Pulse warns about, and its traffic by billing period. */
export function MachineUsage({ machineId }: { machineId: string }) {
  const { data } = useSuspenseQuery(pulseUsageQuery(machineId));
  if (!data) return null;
  const { usage, pulse } = data;
  return (
    <div className="flex flex-col gap-6 pt-2">
      {usage ? (
        <CurrentUsage usage={usage} />
      ) : (
        <p className="m-0">Pulse has not reported anything about this machine yet.</p>
      )}
      <ConnectToPulse machineId={machineId} data={data} />
      <Traffic data={data} />
      {pulse.address && (
        <p className="m-0">
          <a href={pulse.address} target="_blank" rel="noreferrer">
            Open Pulse{' '}
          </a>{' '}
          for history and containers.
        </p>
      )}
    </div>
  );
}

function CurrentUsage({ usage }: { usage: NonNullable<PulseUsage['usage']> }) {
  const { isUp, cpuPercent, threads, alerts, isCurrent, readAt, reportedAt } = usage;
  const count = threads === null ? '' : ` of ${threads} ${threads === 1 ? 'thread' : 'threads'}`;
  const values: [label: string, text: string][] = [
    ['State', isUp === null ? unknownText : isUp ? 'Online' : 'Offline'],
    ['CPU', cpuPercent === null ? unknownText : `${cpuPercent.toFixed(1)}%${count}`],
    ['RAM', usedText(usage.memoryUsedBytes, usage.memoryTotalBytes)],
    ['Disk', usedText(usage.diskUsedBytes, usage.diskTotalBytes)],
    ['Running since', usage.startedAt ?? unknownText],
    ['Last report', reportedAt ?? unknownText],
  ];
  return (
    <section aria-label="Current usage">
      <h3 className="mt-0 mb-2 text-base font-semibold">Current usage</h3>
      {!isCurrent && (
        <Alert className="mb-3" type="warning" showIcon title={`Outdated data, read from Pulse ${readAt}`} />
      )}
      <dl className="m-0 grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
        {values.map(([label, text]) => (
          <div key={label}>
            <dt className="text-text-secondary">{label}</dt>
            <dd className="m-0">{text}</dd>
          </div>
        ))}
      </dl>
      {alerts.length > 0 && (
        <ul aria-label="Pulse alerts" className="m-0 mt-4 flex list-none flex-col gap-2 p-0">
          {alerts.map(({ id, severity, message, since }) => (
            <li key={id} className="break-words">
              <Tag color={severity === 'critical' ? 'error' : 'warning'}>
                {severity === 'critical' ? 'Critical' : 'Warning'}
              </Tag>
              {message}
              {since && <span className="text-text-secondary"> · since {since}</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const installTexts = {
  server: { first: 'Install the Pulse agent', again: 'Install the Pulse agent again' },
  proxmoxNode: { first: 'Add to Pulse', again: 'Add to Pulse again' },
};

interface InstallButtonProps {
  machineId: string;
  isProxmoxNode: boolean;
  isAgain: boolean;
}

function InstallButton({ machineId, isProxmoxNode, isAgain }: InstallButtonProps) {
  const text = isProxmoxNode ? installTexts.proxmoxNode : installTexts.server;
  const change = useChange();
  const navigate = useNavigate();
  const [isStarting, setIsStarting] = useState(false);
  const start = async () => {
    setIsStarting(true);
    const result = await change(() => startPulseInstallation({ data: { machineId } }), 'The job is in the queue');
    setIsStarting(false);
    if (result) await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
  };
  return (
    <Button type={isAgain ? 'default' : 'primary'} loading={isStarting} onClick={() => void start()}>
      {isAgain ? text.again : text.first}
    </Button>
  );
}

/** Above the tabs, for a machine whose setup ended without Pulse. */
export function PulseWarning({ machineId }: { machineId: string }) {
  const { data } = useSuspenseQuery(pulseUsageQuery(machineId));
  if (!data?.connectionProblem) return null;
  const { connectionProblem, installProblem, isProxmoxNode } = data;
  return (
    <Alert
      className="mb-4"
      type="warning"
      showIcon
      title="The setup could not connect this machine to Pulse"
      description={
        <>
          <p className="mt-0 mb-2 break-words">
            <LinkedText text={connectionProblem} />
          </p>
          {installProblem ? (
            <p className="m-0">
              <LinkedText text={installProblem} />.
            </p>
          ) : (
            <InstallButton machineId={machineId} isProxmoxNode={isProxmoxNode} isAgain />
          )}
        </>
      }
    />
  );
}

/** Installs the agent, or says what has to be done first. Nothing for a Proxmox node whose setup did it. */
function ConnectToPulse({ machineId, data }: { machineId: string; data: PulseUsage }) {
  const { usage, installProblem, connectionProblem, isCentral, isProxmoxNode } = data;
  // The warning above the tabs has the button then.
  if (connectionProblem) return null;
  if (isCentral) {
    return usage ? null : (
      <div>
        <p className="mt-0 mb-2">
          Fleet never changes the Fleet host. This command installs Pulse and its agent there:
        </p>
        <Command where="On your workstation, in the Fleet folder" text={installerCommand} />
      </div>
    );
  }
  if (installProblem) {
    return usage ? null : (
      <p className="m-0">
        <LinkedText text={installProblem} />.
      </p>
    );
  }
  return (
    <div>
      <InstallButton machineId={machineId} isProxmoxNode={isProxmoxNode} isAgain={Boolean(usage)} />
      <p className="mt-2 mb-0 text-text-secondary">
        {isProxmoxNode
          ? 'Pulse reads the node and its guests through the read-only account. Nothing is installed on the node.'
          : 'The agent only reports and accepts no commands. To see containers, it is in the docker group, which is as powerful as root.'}
      </p>
    </div>
  );
}

const describeCounting = ({ traffic: { counting, resetDay, isUnmetered } }: PulseUsage): string[] => [
  ...(isUnmetered ? ['No limit'] : []),
  counting === 'unknown'
    ? 'Counting method not confirmed. Inbound and outbound traffic together are compared with the allowance, because that is the strictest method'
    : `Counted: ${trafficCountingLabels[counting]}`,
  resetDay === null
    ? 'Reset day not confirmed, so these are calendar months'
    : `The count resets on day ${resetDay} of the month`,
];

function Traffic({ data }: { data: PulseUsage }) {
  const { traffic, countedInterfaces, isAtHome, isProxmoxNode, usage } = data;
  const { periods, allowanceTb } = traffic;
  if (isAtHome) return null;
  const emptyText = isProxmoxNode
    ? 'Pulse does not report the traffic of a Proxmox node.'
    : usage
      ? 'No traffic counted yet.'
      : 'Traffic is counted once Pulse knows the machine.';
  return (
    <section aria-label="Traffic">
      <h3 className="mt-0 mb-2 text-base font-semibold">Traffic</h3>
      {periods.length === 0 ? (
        <p className="m-0">{emptyText}</p>
      ) : (
        <>
          <p className="mt-0 mb-3">
            Estimated by Fleet from the machine&apos;s network counters
            {countedInterfaces.length > 0 && ` (${countedInterfaces.join(', ')})`}. You are billed by the
            provider&apos;s own measurement.
          </p>
          <ul className="mt-0 mb-3 list-disc ps-5">
            {describeCounting(data).map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
          <Table
            size="small"
            rowKey="id"
            pagination={false}
            scroll={{ x: 'max-content' }}
            dataSource={periods}
            columns={[
              {
                title: 'Period',
                render: (_, { start, end, isRunning, isComplete }) => (
                  <>
                    {start} to {end}
                    {isRunning && <Tag className="ms-2">Now</Tag>}
                    {!isComplete && (
                      <div className="text-xs text-text-secondary">
                        Incomplete: part of this period was not recorded
                      </div>
                    )}
                  </>
                ),
              },
              { title: 'In', render: (_, { inTb }) => `${formatTerabytes(inTb)} TB` },
              { title: 'Out', render: (_, { outTb }) => `${formatTerabytes(outTb)} TB` },
              {
                title: allowanceTb === null ? 'Counted' : `Counted of ${allowanceTb} TB`,
                render: (_, { countedTb, percent }) =>
                  `${formatTerabytes(countedTb)} TB${percent === null ? '' : ` (${percent}%)`}`,
              },
            ]}
          />
        </>
      )}
    </section>
  );
}
