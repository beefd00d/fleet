import { useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Button, Card, Descriptions, Popconfirm, Space } from 'antd';
import { rolesQuery } from '../../functions/catalog';
import { cancelMachineOrder } from '../../functions/machines';
import type { MachinePage } from '../../server/machines/readMachine';
import { CopyableText } from '../common/CopyableText';
import { useChange } from '../common/useChange';
import { RoleHintList } from '../roles/RoleHints';
import { AddressForm } from './AddressList';

const possibleSystems = 'Debian 13, Ubuntu 24.04 LTS or Ubuntu 26.04 LTS';

/** What to look for and what to type on the provider's order form. Always the name, never the identifier. */
export function OrderCard({ machine }: { machine: MachinePage }) {
  const { data: roles } = useSuspenseQuery(rolesQuery());
  const navigate = useNavigate();
  const change = useChange();
  const role = roles.find(({ id }) => id === machine.primaryRoleId);
  const name = machine.name ?? '';
  const cancel = async () => {
    const result = await change(
      () => cancelMachineOrder({ data: { machineId: machine.id } }),
      `Cancelled. ${name} is available again`,
    );
    if (result) await navigate({ to: '/' });
  };
  return (
    <Card title={`Order ${name}`} className="mb-4" data-testid="order-card">
      {role && (
        <section aria-label={`What ${role.name} needs`} className="mb-4">
          <h3 className="mt-0 mb-2 text-base font-semibold">
            {role.name}: {role.summary}
          </h3>
          <RoleHintList role={role} />
        </section>
      )}
      <Descriptions
        column={1}
        size="small"
        bordered
        className="mb-4"
        items={[
          ...(machine.hostname
            ? [{ key: 'hostname', label: 'Hostname', children: <CopyableText text={machine.hostname} /> }]
            : []),
          {
            key: 'short',
            label: machine.hostname ? 'Hostname, if dots are not allowed' : 'Hostname',
            children: <CopyableText text={name} />,
          },
          { key: 'label', label: 'Label', children: <CopyableText text={name} /> },
          {
            key: 'key',
            label: 'SSH key',
            children: machine.publicKey ? (
              <CopyableText text={machine.publicKey} />
            ) : (
              'Use your own. Fleet does not have a key yet'
            ),
          },
          { key: 'system', label: 'System', children: possibleSystems },
        ]}
      />
      <Space wrap>
        <AddressForm
          machineId={machine.id}
          {...(machine.locationId && machine.city && { expectedPlace: { id: machine.locationId, city: machine.city } })}
          trigger={<Button type="primary">I have its IP address</Button>}
        />
        <Popconfirm
          title={`Cancel the order of ${name}?`}
          description={`${name} and ${machine.identifier ?? 'its identifier'} become available again.`}
          okText="Cancel the order"
          cancelText="Keep it"
          onConfirm={() => void cancel()}
        >
          <Button danger>Cancel the order</Button>
        </Popconfirm>
      </Space>
    </Card>
  );
}
