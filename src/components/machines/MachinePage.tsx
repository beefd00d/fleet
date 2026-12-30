import { PageContainer } from '@ant-design/pro-components';
import { Alert, Card, Space, Tabs, Tag, Timeline } from 'antd';
import type { MouseEvent } from 'react';
import type { MachineEvent } from '../../server/events/events';
import type { MachinePage as MachinePageData } from '../../server/machines/readMachine';
import type { JobSummary } from '../../shared';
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
  return (
    <PageContainer
      title={machineTitle(machine)}
      subTitle={machine.identifier}
      tags={machine.isCentral ? <Tag>Central</Tag> : undefined}
      extra={
        <Space wrap>
          <SetUpButton machine={machine} />
          {machine.primaryRoleId && machine.locationId && (
            <AssignMachine
              machine={{ ...machine, primaryRoleId: machine.primaryRoleId, locationId: machine.locationId }}
            />
          )}
        </Space>
      }
      content={
        <>
          <StatusText status={machine.status} />
          <span className="text-text-secondary"> · {machine.reasons.join('. ')}</span>
        </>
      }
    >
      {machine.lifecycle === 'awaiting_ip' && <OrderCard machine={machine} />}
      {machine.roleNote && <Alert className="mb-4" type="warning" showIcon title={machine.roleNote} />}
      <Card size="small">
        <Tabs
          onMouseDown={keepTabsInPlace}
          // A link to the guests of a machine that is no Proxmox node any more.
          activeKey={tab === 'guests' && !machine.guests ? 'overview' : tab}
          onChange={(key) => isMachineTab(key) && onTab(key)}
          items={[
            { key: 'overview', label: 'Overview', children: <MachineOverview machine={machine} /> },
            { key: 'costs', label: 'Costs and traffic', children: <MachineCosts machine={machine} /> },
            { key: 'addresses', label: 'Addresses', children: <AddressList machine={machine} /> },
            { key: 'disks', label: 'Disks', children: <DiskList machine={machine} /> },
            ...(machine.guests ? [{ key: 'guests', label: 'Guests', children: <GuestList machine={machine} /> }] : []),
            { key: 'jobs', label: 'Jobs', children: <JobList jobs={jobs} /> },
            { key: 'events', label: 'Events', children: <EventList events={events} /> },
          ]}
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
