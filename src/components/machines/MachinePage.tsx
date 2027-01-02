import { PageContainer } from '@ant-design/pro-components';
import { Link } from '@tanstack/react-router';
import { Alert, Card, Space, Tabs, Tag, Timeline } from 'antd';
import type { ReactNode } from 'react';
import type { MachineEvent } from '../../server/events/events';
import type { MachinePage as MachinePageData } from '../../server/machines/readMachine';
import type { ShownSchedule } from '../../server/schedules/listSchedules';
import { isServer, machineTabNames, type JobSummary, type MachineTab } from '../../shared';
import { LinkedText, MachineOfTexts } from '../common/LinkedText';
import { BenchmarksTab } from '../benchmarks/BenchmarksTab';
import { SetUpButton } from '../bootstrap/SetUpButton';
import { MachineCheckList } from '../checks/MachineCheckList';
import { UnfinishedSetup } from '../checks/UnfinishedSetup';
import { DokployWarning, MachineInDokploy } from '../dokploy/MachineInDokploy';
import { FirewallTab } from '../firewall/FirewallTab';
import { HardwareTab } from '../hardware/HardwareTab';
import { JobList } from '../jobs/JobList';
import { ErrorsTab } from '../logs/ErrorsTab';
import { MachineUpdates } from '../machineUpdates/MachineUpdates';
import { ServicesTab } from '../services/ServicesTab';
import { StorageTab } from '../sftp/StorageTab';
import { SystemTab } from '../system/SystemTab';
import { ScheduleList } from '../schedules/ScheduleList';
import { UptimeView } from '../uptime/UptimeView';
import { AddressList } from './AddressList';
import { AssignMachine } from './AssignMachine';
import { DiskList } from './DiskList';
import { GuestList } from './GuestList';
import { MachineCosts, MachineOverview } from './MachineOverview';
import { isMachineTab } from './machineTabs';
import { MachineUsage, PulseWarning } from './MachineUsage';
import { MachineSources } from './MachineSources';
import { machineTitle } from './machineText';
import { OrderCard } from './OrderCard';
import { StatusText } from './StatusText';
import { TrueNasTab } from './trueNas/TrueNasTab';

interface MachinePageProps {
  machine: MachinePageData;
  events: MachineEvent[];
  jobs: JobSummary[];
  /** Empty for a machine on which Fleet does nothing by itself. */
  schedules: ShownSchedule[];
  tab?: MachineTab;
  onTab: (tab: MachineTab) => void;
}

/** Everything Fleet knows about one machine. */
export function MachinePage({ machine, events, jobs, schedules, tab = 'overview', onTab }: MachinePageProps) {
  const { kind } = machine.details;
  const server = isServer(kind);
  const isWatchedTrueNas = machine.isTrueNas && machine.lifecycle === 'active';
  const isActiveStorage = kind === 'sftp' && machine.lifecycle === 'active';
  const tabLink = (named: MachineTab) => (
    <Link to="/machines/$machineId" params={{ machineId: machine.id }} search={{ tab: named }}>
      {machineTabNames[named]}
    </Link>
  );
  // Those with nothing in them are places for what is not built yet, and stay hidden until then.
  const tabs: { key: MachineTab; label?: string; children: ReactNode; isHidden?: boolean }[] = [
    {
      key: 'overview',
      children: (
        <>
          <MachineOverview machine={machine} />
          <MachineInDokploy machineId={machine.id} />
        </>
      ),
    },
    {
      key: 'services',
      children: <ServicesTab key={machine.id} machineId={machine.id} />,
      isHidden: !server || machine.lifecycle !== 'active',
    },
    {
      key: 'errors',
      children: <ErrorsTab key={machine.id} machineId={machine.id} />,
      isHidden: !server || machine.setupExclusion !== null || machine.lifecycle !== 'active',
    },
    {
      key: 'truenas',
      children: <TrueNasTab key={machine.id} machineId={machine.id} />,
      isHidden: !isWatchedTrueNas,
    },
    {
      key: 'checks',
      children: (
        <MachineCheckList
          machineId={machine.id}
          emptyText={
            isActiveStorage ? (
              <>Fleet checks this storage once you have entered its login on the {tabLink('storage')} tab</>
            ) : machine.isTrueNas ? (
              <>Fleet checks TrueNAS once Pulse reads it. The {tabLink('truenas')} tab explains how</>
            ) : machine.lifecycle === 'failed' ? (
              <UnfinishedSetup machine={machine} jobsLink={tabLink('jobs')} />
            ) : (
              'Fleet checks this machine once it is set up'
            )
          }
        />
      ),
      isHidden: !isActiveStorage && (!server || (machine.setupExclusion !== null && !isWatchedTrueNas)),
    },
    {
      key: 'firewall',
      children: <FirewallTab machineId={machine.id} />,
      isHidden: !server || machine.setupExclusion !== null || machine.lifecycle !== 'active',
    },
    {
      key: 'updates',
      children: <MachineUpdates machineId={machine.id} />,
      isHidden: !server || machine.lifecycle !== 'active',
    },
    {
      key: 'system',
      children: <SystemTab key={machine.id} machineId={machine.id} />,
      // Both come from a login on the machine, and Fleet has none on TrueNAS.
      isHidden: !server || machine.isTrueNas,
    },
    {
      key: 'hardware',
      children: <HardwareTab key={machine.id} machineId={machine.id} />,
      isHidden: !server || machine.setupExclusion !== null || machine.lifecycle !== 'active',
    },
    {
      key: 'storage',
      children: <StorageTab key={machine.id} machineId={machine.id} />,
      isHidden: !isActiveStorage,
    },
    {
      key: 'uptime',
      children: <UptimeView key={machine.id} machineId={machine.id} />,
      isHidden: machine.lifecycle !== 'active',
    },
    {
      key: 'benchmarks',
      children: <BenchmarksTab key={machine.id} machineId={machine.id} />,
      // A retired one keeps its results.
      isHidden: !server || machine.setupExclusion !== null || !['active', 'retired'].includes(machine.lifecycle),
    },
    { key: 'usage', children: <MachineUsage machineId={machine.id} />, isHidden: !server },
    { key: 'costs', ...(server && { label: 'Costs and traffic' }), children: <MachineCosts machine={machine} /> },
    {
      key: 'addresses',
      children: <AddressList machine={machine} />,
      isHidden: kind === 'sftp' && machine.addresses.length === 0,
    },
    { key: 'disks', children: <DiskList machine={machine} />, isHidden: !server || machine.isTrueNas },
    { key: 'guests', children: <GuestList machine={machine} />, isHidden: !machine.guests },
    {
      key: 'schedules',
      children: <ScheduleList schedules={schedules} />,
      isHidden: schedules.length === 0,
    },
    { key: 'jobs', children: <JobList jobs={jobs} />, isHidden: !server },
    { key: 'events', children: <EventList events={events} /> },
  ];
  const shownTabs = tabs.filter(({ isHidden }) => !isHidden);
  return (
    <MachineOfTexts value={machine.id}>
      <PageContainer
        title={machineTitle(machine)}
        subTitle={machine.identifier}
        tags={machine.isCentral ? <Tag>Fleet host</Tag> : undefined}
        extra={
          <Space wrap>
            <SetUpButton machine={machine} />
            {machine.locationId && (machine.primaryRoleId || !server) && (
              <AssignMachine machine={{ ...machine, locationId: machine.locationId }} />
            )}
          </Space>
        }
        content={
          <>
            <StatusText status={machine.status} isDown={machine.isDown} />
            <span className="text-text-secondary"> · {machine.reasons.join('. ')}</span>
            <MachineSources sources={machine.sources} />
            {machine.setupExclusion && (
              <p className="mt-1 mb-0 text-text-secondary">
                <LinkedText text={machine.setupExclusion} />.
              </p>
            )}
          </>
        }
      >
        {machine.lifecycle === 'awaiting_ip' && <OrderCard machine={machine} />}
        {machine.roleNote && (
          <Alert className="mb-4" type="warning" showIcon title={<LinkedText text={machine.roleNote} />} />
        )}
        <DokployWarning machineId={machine.id} />
        <PulseWarning machineId={machine.id} />
        <Card size="small">
          <Tabs
            activeKey={shownTabs.some(({ key }) => key === tab) ? tab : 'overview'}
            onChange={(key) => isMachineTab(key) && onTab(key)}
            items={shownTabs.map(({ key, label = machineTabNames[key], children }) => ({ key, label, children }))}
          />
        </Card>
      </PageContainer>
    </MachineOfTexts>
  );
}

function EventList({ events }: { events: MachineEvent[] }) {
  if (events.length === 0) return <p>No events for this machine yet.</p>;
  return (
    <Timeline
      className="pt-2"
      items={events.map(({ id, message, actor, at }) => ({
        key: id,
        content: (
          <>
            <div className="break-words whitespace-pre-line">{message}</div>
            <div className="text-text-secondary">
              {at}, {actor}
            </div>
          </>
        ),
      }))}
    />
  );
}
