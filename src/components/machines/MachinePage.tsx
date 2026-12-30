import { PageContainer } from '@ant-design/pro-components';
import { useNavigate } from '@tanstack/react-router';
import { Button, Card, Space, Tabs, Tag, Timeline } from 'antd';
import type { MachineEvent } from '../../server/events/events';
import type { MachinePage as MachinePageData } from '../../server/machines/readMachine';
import { AddressList } from './AddressList';
import { AssignMachine } from './AssignMachine';
import { EditMachine } from './EditMachine';
import { MachineCosts, MachineOverview } from './MachineOverview';
import { machineTitle } from './machineText';
import { OrderCard } from './OrderCard';
import { StatusText } from './StatusText';

const lifecyclesToSetUp: readonly MachinePageData['lifecycle'][] = ['draft', 'failed'];

/** Everything Fleet knows about one machine. */
export function MachinePage({ machine, events }: { machine: MachinePageData; events: MachineEvent[] }) {
  const navigate = useNavigate();
  return (
    <PageContainer
      title={machineTitle(machine)}
      subTitle={machine.identifier}
      tags={machine.isCentral ? <Tag>Central</Tag> : undefined}
      extra={
        <Space wrap>
          {lifecyclesToSetUp.includes(machine.lifecycle) && (
            <Button
              type="primary"
              onClick={() => void navigate({ to: '/machines/$machineId/setup', params: { machineId: machine.id } })}
            >
              Set up
            </Button>
          )}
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
