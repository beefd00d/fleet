import { PageContainer } from '@ant-design/pro-components';
import { Alert, Card, Space, Tabs, Tag, Timeline } from 'antd';
import type { ReactNode } from 'react';
import type { MachineEvent } from '../../server/events/events';
import type { MachinePage as MachinePageData } from '../../server/machines/readMachine';
import type { ShownSchedule } from '../../server/schedules/listSchedules';
import { isServer, type JobSummary } from '../../shared';
import { BenchmarksTab } from '../benchmarks/BenchmarksTab';
import { SetUpButton } from '../bootstrap/SetUpButton';
import { MachineCheckList } from '../checks/MachineCheckList';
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
import { isMachineTab, type MachineTab } from './machineTabs';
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
  // Those with nothing in them are places for what is not built yet, and stay hidden until then.
  const tabs: { key: MachineTab; label: string; children: ReactNode; isHidden?: boolean }[] = [
    {
      key: 'overview',
      label: 'Overview',
      children: (
        <>
          <MachineOverview machine={machine} />
          <MachineInDokploy machineId={machine.id} />
        </>
      ),
    },
    {
      key: 'services',
      label: 'Services',
      children: <ServicesTab key={machine.id} machineId={machine.id} />,
      isHidden: !server || machine.lifecycle !== 'active',
    },
    {
      key: 'errors',
      label: 'Errors',
      children: <ErrorsTab key={machine.id} machineId={machine.id} />,
      isHidden: !server || machine.setupExclusion !== null || machine.lifecycle !== 'active',
    },
    {
      key: 'truenas',
      label: 'TrueNAS',
      children: <TrueNasTab key={machine.id} machineId={machine.id} />,
      isHidden: !isWatchedTrueNas,
    },
    {
      key: 'checks',
      label: 'Checks',
      children: (
        <MachineCheckList
          machineId={machine.id}
          emptyText={
            isActiveStorage
              ? 'Fleet checks this storage once you entered its login on the tab Storage'
              : machine.isTrueNas
                ? 'Fleet checks TrueNAS once Pulse reads it. The tab TrueNAS says how'
                : 'Fleet checks this machine once it is set up'
          }
        />
      ),
      isHidden: !isActiveStorage && (!server || (machine.setupExclusion !== null && !isWatchedTrueNas)),
    },
    {
      key: 'firewall',
      label: 'Firewall',
      children: <FirewallTab machineId={machine.id} />,
      isHidden: !server || machine.setupExclusion !== null || machine.lifecycle !== 'active',
    },
    {
      key: 'updates',
      label: 'Updates',
      children: <MachineUpdates machineId={machine.id} />,
      isHidden: !server || machine.lifecycle !== 'active',
    },
    {
      key: 'system',
      label: 'System',
      children: <SystemTab key={machine.id} machineId={machine.id} />,
      // Both come from a login on the machine, and Fleet has none on TrueNAS.
      isHidden: !server || machine.isTrueNas,
    },
    {
      key: 'hardware',
      label: 'Hardware',
      children: <HardwareTab key={machine.id} machineId={machine.id} />,
      isHidden: !server || machine.setupExclusion !== null || machine.lifecycle !== 'active',
    },
    {
      key: 'storage',
      label: 'Storage',
      children: <StorageTab key={machine.id} machineId={machine.id} />,
      isHidden: !isActiveStorage,
    },
    {
      key: 'uptime',
      label: 'Uptime',
      children: <UptimeView key={machine.id} machineId={machine.id} />,
      isHidden: machine.lifecycle !== 'active',
    },
    {
      key: 'benchmarks',
      label: 'Benchmarks',
      children: <BenchmarksTab key={machine.id} machineId={machine.id} />,
      // A retired one keeps its results.
      isHidden: !server || machine.setupExclusion !== null || !['active', 'retired'].includes(machine.lifecycle),
    },
    { key: 'usage', label: 'Usage', children: <MachineUsage machineId={machine.id} />, isHidden: !server },
    { key: 'costs', label: server ? 'Costs and traffic' : 'Costs', children: <MachineCosts machine={machine} /> },
    {
      key: 'addresses',
      label: 'Addresses',
      children: <AddressList machine={machine} />,
      isHidden: kind === 'sftp' && machine.addresses.length === 0,
    },
    { key: 'disks', label: 'Disks', children: <DiskList machine={machine} />, isHidden: !server || machine.isTrueNas },
    { key: 'guests', label: 'Guests', children: <GuestList machine={machine} />, isHidden: !machine.guests },
    {
      key: 'schedules',
      label: 'Schedules',
      children: <ScheduleList schedules={schedules} />,
      isHidden: schedules.length === 0,
    },
    { key: 'jobs', label: 'Jobs', children: <JobList jobs={jobs} />, isHidden: !server },
    { key: 'events', label: 'Events', children: <EventList events={events} /> },
  ];
  const shownTabs = tabs.filter(({ isHidden }) => !isHidden);
  return (
    <PageContainer
      title={machineTitle(machine)}
      subTitle={machine.identifier}
      tags={machine.isCentral ? <Tag>Central</Tag> : undefined}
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
          {machine.setupExclusion && <p className="mt-1 mb-0 text-text-secondary">{machine.setupExclusion}.</p>}
        </>
      }
    >
      {machine.lifecycle === 'awaiting_ip' && <OrderCard machine={machine} />}
      {machine.roleNote && <Alert className="mb-4" type="warning" showIcon title={machine.roleNote} />}
      <DokployWarning machineId={machine.id} />
      <PulseWarning machineId={machine.id} />
      <Card size="small">
        <Tabs
          activeKey={shownTabs.some(({ key }) => key === tab) ? tab : 'overview'}
          onChange={(key) => isMachineTab(key) && onTab(key)}
          items={shownTabs.map(({ key, label, children }) => ({ key, label, children }))}
        />
      </Card>
    </PageContainer>
  );
}

function EventList({ events }: { events: MachineEvent[] }) {
  if (events.length === 0) return <p>Nothing has happened to this machine yet.</p>;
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
