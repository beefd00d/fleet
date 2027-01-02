import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, App, Button, Popconfirm, Tag } from 'antd';
import { useState } from 'react';
import {
  logDeliveryQuery,
  sendFromAllMachines,
  startLogServer,
  startLogTest,
  type ShownLogDelivery,
} from '../../functions/logServers';
import { silentMinutes } from '../../shared';
import { Command } from '../common/Command';
import { LinkedText, MachineOfTexts } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';
import { IntegrationCard, type IntegrationStatus } from '../integrations/IntegrationCard';
import { useStartJob } from '../machineUpdates/useStartJob';

const installerCommand = './bootstrap/install.sh --logs root@<address of the Fleet host>';
const hoursPerDay = 24;

const sendingTags: Record<ShownLogDelivery['machines'][number]['sends'], { color: string; text: string }> = {
  yes: { color: 'success', text: 'Sends its logs' },
  no: { color: 'warning', text: 'Does not send its logs' },
  other: { color: 'warning', text: 'Not to every log server' },
  unknown: { color: 'default', text: 'Unknown' },
};

const MachineLink = ({ id, name }: { id: string; name: string }) => (
  <Link to="/machines/$machineId" params={{ machineId: id }}>
    {name}
  </Link>
);

const describeTime = (hours: number) =>
  hours >= 2 * hoursPerDay ? `${Math.floor(hours / hoursPerDay)} days` : hours === 1 ? '1 hour' : `${hours} hours`;

/** What is missing, in the words of the spec. Null when there are two log servers. */
function describeCopies({ isReadable, servers, mostServers }: ShownLogDelivery): string | null {
  if (!isReadable) return 'This version of Fleet cannot read its list of log servers. Update Fleet';
  if (servers.length === 0) return 'Logs are not being collected';
  return servers.length < mostServers ? 'Logs have only one copy' : null;
}

const describeLines = (count: number) => `${count} ${count === 1 ? 'line' : 'lines'}`;

function ServerList({ servers }: Pick<ShownLogDelivery, 'servers'>) {
  const { isStarting, start } = useStartJob();
  return (
    <ul className="m-0 flex list-none flex-col gap-4 p-0">
      {servers.map(({ machineId, name, address, space, isReadOnly, health, testProblem, installProblem }) => (
        <li key={machineId} className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <MachineLink id={machineId} name={name} />
            <code className="break-all">{address}</code>
            <Popconfirm
              title={`Stop the log server on ${name} for 3 minutes?`}
              description="The other log server continues. Each machine keeps the missing lines and sends them afterwards. Logs from TrueNAS may have a gap."
              okText="Stop and test"
              onConfirm={() => void start(() => startLogTest({ data: { machineId } }))}
            >
              <Button size="small" disabled={testProblem !== null || isStarting} aria-label={`Test ${name}`}>
                Test
              </Button>
            </Popconfirm>
            <Button
              size="small"
              disabled={installProblem !== null || isStarting}
              aria-label={`Install again on ${name}`}
              onClick={() => void start(() => startLogServer({ data: { machineId } }))}
            >
              Install again
            </Button>
          </div>
          {health?.silentSince && (
            <Alert type="warning" showIcon title={`It has not responded since ${health.silentSince}`} />
          )}
          {health?.isRefusing && (
            <Alert
              type="error"
              showIcon
              title="It discards today's lines. They are lost unless the other log server has them. Restart it with “sudo systemctl restart fleet-log-store”, then choose Install again"
            />
          )}
          {health?.hasLaterDays && (
            <Alert
              type="warning"
              showIcon
              title="It has lines dated later than tomorrow, which can push out today's logs. An up-to-date log server removes them within an hour. If this stays, choose Install again"
            />
          )}
          {isReadOnly && (
            <Alert
              type="error"
              showIcon
              title="Its disk is nearly full, so it no longer accepts logs. Free up some space on it"
            />
          )}
          {space && <span className="text-text-secondary">{space}</span>}
          {health !== null && health.linesAhead > 0 && (
            <span className="text-text-secondary">
              {describeLines(health.linesAhead)} with a time in the future, from machines with a wrong clock.
            </span>
          )}
          {health !== null && health.discardedLines > 0 && (
            <span className="text-text-secondary">
              {describeLines(health.discardedLines)} discarded since its last start, because they were dated later than
              tomorrow (UTC).
            </span>
          )}
          {testProblem && (
            <span className="text-text-secondary">
              Cannot be tested now:{' '}
              <MachineOfTexts value={machineId}>
                <LinkedText text={testProblem} />
              </MachineOfTexts>
            </span>
          )}
          {installProblem && (
            <span className="text-text-secondary">
              Cannot be installed again now:{' '}
              <MachineOfTexts value={machineId}>
                <LinkedText text={installProblem} />
              </MachineOfTexts>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function CandidateList({ candidates }: Pick<ShownLogDelivery, 'candidates'>) {
  const { isStarting, start } = useStartJob();
  return (
    <ul className="m-0 flex list-none flex-col gap-2 p-0">
      {candidates.map(({ id, name, problem }) => (
        <li key={id} className="flex flex-wrap items-center gap-2">
          <MachineLink id={id} name={name} />
          <Button
            size="small"
            disabled={problem !== null || isStarting}
            aria-label={`Install the log server on ${name}`}
            onClick={() => void start(() => startLogServer({ data: { machineId: id } }))}
          >
            Install the log server
          </Button>
          {problem && (
            <span className="text-text-secondary">
              <MachineOfTexts value={id}>
                <LinkedText text={problem} />
              </MachineOfTexts>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function NotSetUpList({ notSetUp, roleName }: Pick<ShownLogDelivery, 'notSetUp' | 'roleName'>) {
  return (
    <div>
      <p className="mt-0 mb-2">
        {notSetUp.length === 1 ? 'This machine has' : 'These machines have'} the role {roleName}, but Fleet has not set{' '}
        {notSetUp.length === 1 ? 'it' : 'them'} up yet:
      </p>
      <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Machines to set up first">
        {notSetUp.map(({ id, name, canSetUp }) => (
          <li key={id} className="flex flex-wrap items-center gap-2">
            <MachineLink id={id} name={name} />
            {canSetUp && (
              <Link to="/machines/$machineId/setup" params={{ machineId: id }} aria-label={`Set up ${name}`}>
                Set up
              </Link>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function SenderList({ machines }: Pick<ShownLogDelivery, 'machines'>) {
  const change = useChange();
  const { modal } = App.useApp();
  const [isStarting, setIsStarting] = useState(false);
  const central = machines.find(({ isCentral }) => isCentral);
  const isAnyReady = machines.some(({ problem }) => problem === null);
  const sendFromAll = async () => {
    setIsStarting(true);
    const result = await change(() => sendFromAllMachines());
    setIsStarting(false);
    if (!result) return;
    const { started, refused } = result;
    const dialog = modal.info({
      title: started === 1 ? 'One job has started' : `${started} jobs have started`,
      content: (
        <>
          <p>Each machine shows its job on the Jobs tab.</p>
          {refused.length > 0 && (
            <ul>
              {refused.map(({ id, name, problem }) => (
                <li key={id}>
                  {name}:{' '}
                  <MachineOfTexts value={id}>
                    <LinkedText text={problem} onFollow={() => dialog.destroy()} />
                  </MachineOfTexts>
                </li>
              ))}
            </ul>
          )}
        </>
      ),
    });
  };
  return (
    <>
      <ul className="m-0 flex max-h-80 list-none flex-col gap-1 overflow-y-auto p-0" aria-label="Machines that send">
        {machines.map(({ id, name, sends }) => (
          <li key={id} className="flex flex-wrap items-center gap-2">
            <MachineLink id={id} name={name} />
            <Tag color={sendingTags[sends].color}>{sendingTags[sends].text}</Tag>
          </li>
        ))}
      </ul>
      <p className="m-0 text-text-secondary">
        From the last check of each machine, so a change shows after the next one. Fleet tells you if nothing from a
        machine has arrived on a log server for more than {silentMinutes} minutes.
      </p>
      <div>
        <Button type="primary" loading={isStarting} disabled={!isAnyReady} onClick={() => void sendFromAll()}>
          Send from all machines
        </Button>
      </div>
      {central && central.sends !== 'yes' && (
        <div>
          <p className="mt-0 mb-2">Fleet never changes the Fleet host. For {central.name}, run this:</p>
          <Command where="On your workstation, in the Fleet folder" text={installerCommand} />
        </div>
      )}
    </>
  );
}

/** The way of the logs: the two log servers, and which machine sends to them. */
export function LogServers() {
  const { data } = useSuspenseQuery(logDeliveryQuery());
  const { servers, candidates, notSetUp, machines, coveredHours, mostServers, roleName } = data;
  const isOneMissing = servers.length < mostServers;
  const missing = describeCopies(data);
  return (
    <div className="flex flex-col gap-4">
      <p className="m-0">
        Every machine sends its logs to two log servers, and each log server keeps all logs for up to 30 days, or until
        they reach its limit. The two newest days always stay, so they can use more than the limit, until only 5% of the
        disk is free. Each log server needs its own machine, with the role {roleName}.{' '}
        <GuideLink to={guideLinks.logServers}>How it works</GuideLink>
      </p>
      {missing && <Alert type="warning" showIcon title={missing} />}
      {servers.length > 0 && <ServerList servers={servers} />}
      {isOneMissing && candidates.length > 0 && <CandidateList candidates={candidates} />}
      {isOneMissing && notSetUp.length > 0 && <NotSetUpList notSetUp={notSetUp} roleName={roleName} />}
      {isOneMissing && candidates.length + notSetUp.length === 0 && (
        <p className="m-0">
          No {servers.length === 1 ? 'other ' : ''}machine has the role {roleName} yet. Add one and choose that role.
        </p>
      )}
      {servers.length > 0 && (
        <>
          <SenderList machines={machines} />
          {coveredHours !== null && (
            <p className="m-0">
              A log server can be down for about {describeTime(coveredHours)} before the machine with the most logs
              starts to lose its oldest ones.
            </p>
          )}
        </>
      )}
    </div>
  );
}

function describeStatus(delivery: ShownLogDelivery): IntegrationStatus {
  if (!delivery.isReadable) return { color: 'error', text: 'Cannot be read' };
  if (delivery.servers.length === 0) return { color: 'default', text: 'Not set' };
  const isWhole =
    describeCopies(delivery) === null &&
    delivery.machines.every(({ sends }) => sends === 'yes') &&
    !delivery.servers.some(
      ({ isReadOnly, health }) => isReadOnly || health?.silentSince || health?.isRefusing || health?.hasLaterDays,
    );
  return isWhole ? { color: 'success', text: 'Two copies' } : { color: 'warning', text: 'Needs attention' };
}

export function LogServersCard() {
  const { data } = useSuspenseQuery(logDeliveryQuery());
  return (
    <IntegrationCard title="Log servers" name="log-servers" status={describeStatus(data)}>
      <LogServers />
    </IntegrationCard>
  );
}
