import { Alert, Empty, Progress, Tag, Typography } from 'antd';
import type { ReactNode } from 'react';
import type { DiskEntry, GroupEntry, SpaceUse, VolumeEntry } from '../../server/machines/describeStorage';
import type { MachinePage } from '../../server/machines/readMachine';

/** The disks of a machine, what is on them, and what is made of several. Lists, so that they also fit on a phone. */
export function DiskList({ machine }: { machine: MachinePage }) {
  const { disks, groups, filesystems } = machine.storage;
  return (
    <>
      {disks === null && filesystems.length === 0 && <Empty description="Not detected yet" />}
      {disks === null && filesystems.length > 0 && (
        <p className="mt-0 mb-4 text-text-secondary">
          {machine.virtualization === 'lxc'
            ? 'A container uses the disks of its host, so only its filesystems are known.'
            : 'The disks could not be read. These are the filesystems.'}
        </p>
      )}
      {disks?.length === 0 && <Empty description="No disks found" />}
      {disks?.some(({ volumes }) => volumes === null) && (
        <Alert
          type="info"
          showIcon
          className="mb-4"
          title="Partitions, models and used space are unknown. Reading them needs the current version of fleet-audit on the machine"
        />
      )}
      {disks !== null && disks.length > 0 && (
        <Entries title="Disks">
          {disks.map((disk) => (
            <DiskItem key={disk.device} disk={disk} />
          ))}
        </Entries>
      )}
      {groups.length > 0 && (
        <Entries title="Arrays, pools and volume groups">
          {groups.map((group) => (
            <GroupItem key={group.id} group={group} />
          ))}
        </Entries>
      )}
      {filesystems.length > 0 && (
        <Entries
          title={groups.length > 0 || disks?.some(({ volumes }) => volumes) ? 'Other filesystems' : 'Filesystems'}
        >
          {filesystems.map((filesystem) => (
            <li key={filesystem.name} className={entryClasses}>
              <Volume volume={filesystem} />
            </li>
          ))}
        </Entries>
      )}
      {machine.spaceMeasuredAt && (
        <p className="mb-0 text-text-secondary">Used and free space last read {machine.spaceMeasuredAt}.</p>
      )}
    </>
  );
}

const entryClasses = 'rounded-lg border border-border p-3';

function Entries({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="mb-4">
      <h3 className="mt-0 mb-2 text-base font-semibold">{title}</h3>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">{children}</ul>
    </section>
  );
}

function Heading({ name, size, children }: { name: string; size: string | null; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className="font-semibold wrap-anywhere">{name}</span>
      {size && <span className="text-text-secondary">{size}</span>}
      {children}
    </div>
  );
}

function DiskItem({ disk }: { disk: DiskEntry }) {
  const { device, kind, size, model, serial, isSystemDisk, isEncrypted, membership, volumes, use } = disk;
  return (
    <li className={entryClasses}>
      <Heading name={device} size={size}>
        <Tag>{kind}</Tag>
        {isSystemDisk && <Tag color="blue">System disk</Tag>}
        {isEncrypted && <Tag>Encrypted</Tag>}
      </Heading>
      <div className="mt-1 wrap-anywhere text-text-secondary">
        {model && <div>{model}</div>}
        {serial && (
          <div>
            Serial number{' '}
            <Typography.Text copyable className="font-mono">
              {serial}
            </Typography.Text>
          </div>
        )}
        {membership && <div>{membership}</div>}
        {use && <div>{use}</div>}
        {volumes?.length === 0 && !membership && <div>No partitions or filesystem found</div>}
      </div>
      <Volumes of={device} volumes={volumes ?? []} />
    </li>
  );
}

function GroupItem({ group }: { group: GroupEntry }) {
  const { title, level, size, members, incomplete, isStopped, isReadOnly, use, space, volumes } = group;
  return (
    <li className={entryClasses}>
      <Heading name={title} size={size}>
        {level && <Tag>{level}</Tag>}
        {incomplete && <Tag color="warning">{incomplete}</Tag>}
        {isStopped && <Tag color="warning">Not running</Tag>}
        {isReadOnly && <ReadOnlyTag />}
      </Heading>
      <div className="mt-1 wrap-anywhere text-text-secondary">
        {members.length > 0 && <div>Members: {members.join(', ')}</div>}
        {use && <div>{use}</div>}
      </div>
      {space && <Space of={title} space={space} />}
      <Volumes of={title} volumes={volumes} />
    </li>
  );
}

function Volumes({ of, volumes }: { of: string; volumes: VolumeEntry[] }) {
  if (volumes.length === 0) return null;
  return (
    <ul aria-label={`On ${of}`} className="mt-3 mb-0 flex list-none flex-col gap-3 border-t border-border p-0 pt-3">
      {volumes.map((volume) => (
        <li key={volume.name}>
          <Volume volume={volume} />
        </li>
      ))}
    </ul>
  );
}

function Volume({
  volume: { name, size, filesystem, label, isEncrypted, isReadOnly, use, space },
}: {
  volume: VolumeEntry;
}) {
  return (
    <>
      <Heading name={name} size={size}>
        {filesystem && <Tag>{filesystem}</Tag>}
        {isEncrypted && <Tag>Encrypted</Tag>}
        {isReadOnly && <ReadOnlyTag />}
      </Heading>
      <div className="wrap-anywhere text-text-secondary">
        {use}
        {label && `${use ? ', labelled' : 'Labelled'} ${label}`}
      </div>
      {space && <Space of={name} space={space} />}
    </>
  );
}

const ReadOnlyTag = () => <Tag color="warning">Read-only</Tag>;

function Space({ of, space: { text, usedPercent } }: { of: string; space: SpaceUse }) {
  return (
    <div className="mt-1 max-w-md">
      <Progress
        percent={usedPercent}
        showInfo={false}
        size="small"
        status="normal"
        aria-label={`Space used on ${of}`}
      />
      <div className="text-text-secondary">{text}</div>
    </div>
  );
}
