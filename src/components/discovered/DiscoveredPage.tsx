import { useSuspenseQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Alert, Button, Card, Descriptions, Empty, Popconfirm, Select, Space } from 'antd';
import { useState } from 'react';
import {
  discoveredQuery,
  ignoreDiscovered,
  linkDiscovered,
  restoreDiscovered,
  serviceHealthQuery,
  unlinkDiscovered,
} from '../../functions/monitoring';
import type { Discovered, DiscoveredDevice } from '../../server/matching/discovered';
import { CopyableAddress } from '../common/CopyableAddress';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';

/** What the outside services know and Fleet does not. Nothing here becomes a machine before the owner says so. */
export function DiscoveredPage() {
  const { data } = useSuspenseQuery(discoveredQuery());
  const { found, ignored, links, machines } = data;
  const change = useChange();
  return (
    <div className="flex flex-col gap-4">
      <ServiceNotes />
      {found.length === 0 ? (
        <Card>
          <Empty description="Nothing to review" />
        </Card>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-4 p-0" aria-label="Found">
          {found.map((device) => (
            <li key={device.id}>
              <DeviceCard device={device} machines={machines} />
            </li>
          ))}
        </ul>
      )}
      <LinkList title="Linked by you" links={links.filter(({ isByOwner }) => isByOwner)} />
      <LinkList title="Linked by Fleet" links={links.filter(({ isByOwner }) => !isByOwner)} />
      {ignored.length > 0 && (
        <Card size="small" title="Ignored">
          <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Ignored">
            {ignored.map(({ id, name, service }) => (
              <li key={id} className="flex flex-wrap items-center justify-between gap-2">
                <span className="break-all">
                  {name} in {service}
                </span>
                <Button
                  size="small"
                  onClick={() =>
                    void change(() => restoreDiscovered({ data: { itemId: id } }), `${name} is back on the list`)
                  }
                >
                  Show again
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

function LinkList({ title, links }: { title: string; links: Discovered['links'] }) {
  const change = useChange();
  if (links.length === 0) return null;
  return (
    <Card size="small" title={title}>
      <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label={title}>
        {links.map(({ id, name, service, machineId, machineName, isByOwner }) => (
          <li key={id} className="flex flex-wrap items-center justify-between gap-2">
            <span className="break-all">
              {name} in {service} is{' '}
              <Link to="/machines/$machineId" params={{ machineId }}>
                {machineName ?? 'a machine without a name'}
              </Link>
            </span>
            <Popconfirm
              title="Remove this link?"
              description={
                isByOwner
                  ? 'Fleet then matches this machine to a device by address and name again.'
                  : "The device is then ignored. The link comes back as long as the machine has one of the device's addresses."
              }
              okText="Remove"
              onConfirm={() => void change(() => unlinkDiscovered({ data: { linkId: id } }), 'Link removed')}
            >
              <Button size="small">Remove link</Button>
            </Popconfirm>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** How old the list is, and why a service cannot be read. */
function ServiceNotes() {
  const { data: services } = useSuspenseQuery(serviceHealthQuery());
  return services
    .filter(({ lastAttemptAt }) => lastAttemptAt !== null)
    .map(({ key, label, isEnabled, isOutdated, lastSuccessAt, problem }) => {
      const read = lastSuccessAt ? `${label} was last read ${lastSuccessAt}` : `${label} has not been read yet`;
      if (!problem && !isOutdated && isEnabled) {
        return (
          <p key={key} className="m-0 text-text-secondary">
            {read}
          </p>
        );
      }
      return (
        <Alert
          key={key}
          type={isEnabled ? 'warning' : 'info'}
          showIcon
          title={
            isEnabled ? `${read}${isOutdated ? '. This data is outdated' : ''}` : `${read}. Reading it is turned off`
          }
          description={problem && <LinkedText text={problem} />}
        />
      );
    });
}

interface DeviceCardProps {
  device: DiscoveredDevice;
  machines: Discovered['machines'];
}

function DeviceCard({ device, machines }: DeviceCardProps) {
  const { id, name, service, addresses, details, hint, suggestedMachineId } = device;
  const [machineId, setMachineId] = useState(suggestedMachineId);
  const [isBusy, setIsBusy] = useState(false);
  const navigate = useNavigate();
  const change = useChange();
  const run = async (...parameters: Parameters<typeof change>) => {
    setIsBusy(true);
    await change(...parameters);
    setIsBusy(false);
  };
  return (
    <Card size="small" title={<span className="break-all whitespace-normal">{name}</span>} extra={service}>
      {hint && <Alert className="mb-3" type="info" showIcon title={hint} />}
      <Descriptions
        size="small"
        column={{ xs: 1, md: 2 }}
        className="mb-3"
        items={[
          {
            key: 'addresses',
            label: 'Addresses',
            children: (
              <div className="flex flex-col">
                {addresses.map((address) => (
                  <CopyableAddress key={address} address={address} />
                ))}
              </div>
            ),
          },
          ...details.map(({ label, text }) => ({
            key: label,
            label,
            children: <span className="break-all">{text}</span>,
          })),
        ]}
      />
      <Space wrap>
        <Button onClick={() => void navigate({ to: '/machines/new', search: { discovered: id } })}>
          Add as a new machine
        </Button>
        <Space.Compact>
          <Select
            aria-label={`Machine that matches ${name}`}
            className="w-48"
            placeholder="Choose the machine"
            showSearch={{ optionFilterProp: 'label' }}
            value={machineId}
            onChange={setMachineId}
            options={machines.map((machine) => ({
              value: machine.id,
              label: machine.identifier ? `${machine.name} (${machine.identifier})` : machine.name,
            }))}
          />
          <Button
            disabled={!machineId || isBusy}
            onClick={() =>
              machineId && void run(() => linkDiscovered({ data: { itemId: id, machineId } }), `${name} is linked`)
            }
          >
            Link
          </Button>
        </Space.Compact>
        <Button
          disabled={isBusy}
          onClick={() => void run(() => ignoreDiscovered({ data: { itemId: id } }), `${name} is ignored`)}
        >
          Ignore
        </Button>
      </Space>
    </Card>
  );
}
