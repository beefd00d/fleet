import { PageContainer } from '@ant-design/pro-components';
import { Alert, Card, Space, Tabs, Tag, Timeline } from 'antd';
import type { MouseEvent, ReactNode } from 'react';
import type { MachineEvent } from '../../server/events/events';
import type { MachinePage as MachinePageData } from '../../server/machines/readMachine';
import { isServer, type JobSummary } from '../../shared';
import { SetUpButton } from '../bootstrap/SetUpButton';
import { JobList } from '../jobs/JobList';
import { AddressList } from './AddressList';
import { AssignMachine } from './AssignMachine';
import { DiskList } from './DiskList';
import { GuestList } from './GuestList';
import { MachineCosts, MachineOverview } from './MachineOverview';
import { isMachineTab, type MachineTab } from './machineTabs';
import { machineTitle } from './machineText';
import { OrderCard } from './OrderCard';
import { StatusText } from './StatusText';

interface MachinePageProps {
  machine: MachinePageData;
  events: MachineEvent[];
  jobs: JobSummary[];
  tab?: MachineTab;
  onTab: (tab: MachineTab) => void;
}

/**
 * Ant Design scrolls a tab into view when it gets the focus, which a mouse or finger gives before its click. On a phone the
 * click then lands beside the tab and opens nothing. The keyboard still moves the focus.
 */
function keepTabsInPlace(event: MouseEvent) {
  if ((event.target as Element).closest('[role="tab"]')) event.preventDefault();
}

/** Everything Fleet knows about one machine. */
export function MachinePage({ machine, events, jobs, tab = 'overview', onTab }: MachinePageProps) {
  const { kind } = machine.details;
  const server = isServer(kind);
  const tabs: { key: MachineTab; label: string; children: ReactNode; isHidden?: boolean }[] = [
    { key: 'overview', label: 'Overview', children: <MachineOverview machine={machine} /> },
    { key: 'costs', label: server ? 'Costs and traffic' : 'Costs', children: <MachineCosts machine={machine} /> },
    {
      key: 'addresses',
      label: 'Addresses',
      children: <AddressList machine={machine} />,
      isHidden: kind === 'sftp' && machine.addresses.length === 0,
    },
    { key: 'disks', label: 'Disks', children: <DiskList machine={machine} />, isHidden: !server },
    { key: 'guests', label: 'Guests', children: <GuestList machine={machine} />, isHidden: !machine.guests },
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
          <StatusText status={machine.status} />
          <span className="text-text-secondary"> · {machine.reasons.join('. ')}</span>
          {machine.setupExclusion && <p className="mt-1 mb-0 text-text-secondary">{machine.setupExclusion}.</p>}
        </>
      }
    >
      {machine.lifecycle === 'awaiting_ip' && <OrderCard machine={machine} />}
      {machine.roleNote && <Alert className="mb-4" type="warning" showIcon title={machine.roleNote} />}
      <Card size="small">
        <Tabs
          onMouseDown={keepTabsInPlace}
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
