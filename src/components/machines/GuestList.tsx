import { Alert, Collapse, Descriptions, Empty, Tag } from 'antd';
import type { MachinePage } from '../../server/machines/readMachine';
import type { GuestRow } from '../../server/machines/proxmoxFacts';
import { CopyableAddress } from '../common/CopyableAddress';
import { diskText, memoryText, unknownText } from './machineText';

const kindLabels: Record<GuestRow['kind'], { short: string; long: string }> = {
  vm: { short: 'VM', long: 'Virtual machine' },
  lxc: { short: 'LXC', long: 'LXC container' },
};

/** The virtual machines and containers of a Proxmox node. Only the node is asked about them, and nothing can be changed. */
export function GuestList({ machine: { guests, proxmox } }: { machine: MachinePage }) {
  if (!guests || !proxmox?.guestsReadAt)
    return <Empty description="Not read yet. Fleet reads the guests once the node is set up" />;
  return (
    <>
      {proxmox.isOutdated && (
        <Alert
          type="warning"
          showIcon
          className="mb-4"
          title={`Fleet has not been able to read the guests of this node since ${proxmox.guestsReadAt}. The list may be out of date`}
        />
      )}
      {guests.length === 0 ? (
        <Empty description="No virtual machines or containers" />
      ) : (
        <Collapse
          items={guests.map((guest) => ({
            key: guest.id,
            label: <GuestHeading guest={guest} />,
            children: <GuestDetails guest={guest} />,
          }))}
        />
      )}
      <p className="mt-4 mb-0 text-text-secondary">Read from the node {proxmox.guestsReadAt}.</p>
    </>
  );
}

function GuestHeading({ guest }: { guest: GuestRow }) {
  const { number, kind, name, state, isTemplate, goneAt } = guest;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-semibold wrap-anywhere">{name ?? 'No name'}</span>
        <Tag>{`${kindLabels[kind].short} ${number}`}</Tag>
        {goneAt && <Tag color="warning">No longer on the node</Tag>}
        {!goneAt && isTemplate && <Tag>Template</Tag>}
        {!goneAt && !isTemplate && <Tag color={state === 'running' ? 'green' : 'default'}>{state}</Tag>}
      </div>
      <div className="text-text-secondary">
        {coresText(guest)} · {memoryText(guest)} RAM · {diskText(guest)} disk
      </div>
    </div>
  );
}

function coresText({ cores, kind }: GuestRow) {
  if (cores === null) return kind === 'lxc' ? 'All cores' : `${unknownText} cores`;
  return cores === 1 ? '1 core' : `${cores} cores`;
}

function GuestDetails({ guest }: { guest: GuestRow }) {
  const { kind, addresses, disks, bridges, firstSeenAt, lastSeenAt, goneAt } = guest;
  const items = [
    { label: 'Kind', children: kindLabels[kind].long },
    {
      label: 'Addresses',
      children:
        addresses.length === 0
          ? "Unknown. The node only knows the addresses if they are in the guest's settings or the guest agent is running"
          : addresses.map(({ address, networkInterface }) => (
              <div key={`${networkInterface} ${address}`}>
                <CopyableAddress address={address} /> <span className="text-text-secondary">on {networkInterface}</span>
              </div>
            )),
    },
    { label: 'Network bridges', children: bridges.join(', ') || 'None' },
    {
      label: 'Disks',
      children:
        disks.length === 0
          ? 'None'
          : disks.map(({ name, sizeGb }) => (
              <div key={name}>
                {name}: {sizeGb === null ? unknownText : `${sizeGb} GB`}
              </div>
            )),
    },
    { label: 'First seen', children: firstSeenAt },
    goneAt ? { label: 'Gone since', children: goneAt } : { label: 'Last seen', children: lastSeenAt },
  ];
  return <Descriptions column={1} size="small" items={items.map((item) => ({ key: item.label, ...item }))} />;
}
