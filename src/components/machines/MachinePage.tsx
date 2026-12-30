import { PageContainer } from '@ant-design/pro-components';
import { Card, Space, Tabs, Tag, Timeline } from 'antd';
import type { MachineEvent } from '../../server/events/events';
import type { MachinePage as MachinePageData } from '../../server/machines/readMachine';
import type { JobSummary } from '../../shared';
import { JobList } from '../jobs/JobList';
import { SetUpMachine } from '../jobs/SetUpMachine';
import { AddressList } from './AddressList';
import { AssignMachine } from './AssignMachine';
import { EditMachine } from './EditMachine';
import { MachineCosts, MachineOverview } from './MachineOverview';
import { machineTitle } from './machineText';
import { OrderCard } from './OrderCard';
import { StatusText } from './StatusText';

interface MachinePageProperties {
  machine: MachinePageData;
  events: MachineEvent[];
  jobs: JobSummary[];
}

/** Everything Fleet knows about one machine. */
export function MachinePage({ machine, events, jobs }: MachinePageProperties) {
  return (
    <PageContainer
      title={machineTitle({ name: machine.name, providerLabel: machine.details.providerLabel })}
      subTitle={machine.identifier}
      tags={machine.isCentral ? <Tag>Central</Tag> : undefined}
      extra={
        <Space wrap>
          <SetUpMachine machine={machine} />
          {machine.primaryRoleId && machine.locationId && (
            <AssignMachine
              machine={{ ...machine, primaryRoleId: machine.primaryRoleId, locationId: machine.locationId }}
            />
          )}
          <EditMachine machine={machine} />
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
      <Card size="small">
        <Tabs
          items={[
            { key: 'overview', label: 'Overview', children: <MachineOverview machine={machine} /> },
            { key: 'costs', label: 'Costs and traffic', children: <MachineCosts machine={machine} /> },
            { key: 'addresses', label: 'Addresses', children: <AddressList machine={machine} /> },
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
