import { MoreOutlined } from '@ant-design/icons';
import { Link, useNavigate } from '@tanstack/react-router';
import { Button, Dropdown, Tag, Typography } from 'antd';
import { addressScopeLabels, type AddressOwner, type PointedName, type ShownRecord } from '../../shared';
import { CopyableText } from '../common/CopyableText';
import { TimedValue } from '../common/TimedValue';
import { DeleteButton, useDeleteRecords } from './DeleteButton';
import { FindingText } from './FindingText';
import { OutsideChange } from './OutsideChange';
import { PointBackButton } from './PointBackButton';
import { RecordType } from './RecordType';
import { RecordValue } from './RecordValue';
import { withoutDomain } from './recordText';
import { TakeOverButton } from './TakeOverButton';

interface NameItemProps {
  domainName: string;
  entry: PointedName;
  /** The domains that the page is limited to, for the way back. */
  chosen: string | undefined;
}

/** One name with its A and AAAA records, and the machine that has each address. */
export function NameItem({ domainName, entry, chosen }: NameItemProps) {
  const { name, owner, isMachineName, reach, runsOn, records, findings, takeOverProblem } = entry;
  const canChange = owner === 'fleet' && !isMachineName && records.every(({ outside }) => outside === null);
  return (
    <li className="border-0 border-t border-solid border-border py-2">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-1 md:flex-nowrap">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 md:w-80 md:flex-none">
          <strong>
            <CopyableText text={name} />
          </strong>
          {reach === 'tailnet' && <Tag color="purple">Tailscale only</Tag>}
          {isMachineName && <Tag>Name of the machine</Tag>}
          {owner === 'external' && <Tag>Not managed</Tag>}
        </div>
        <div className="order-last flex w-full min-w-0 flex-wrap items-center gap-x-6 gap-y-1 md:order-none md:w-auto md:flex-1">
          {records.map((record) => (
            <span key={record.id} className="flex min-w-0 flex-wrap items-center gap-x-2">
              <AddressRecord record={record} />
              {owner === 'external' && takeOverProblem !== null && (
                <DeleteButton
                  name={name}
                  records={[record]}
                  hasOtherAddress
                  label={`Delete ${record.type} ${record.content}`}
                />
              )}
            </span>
          ))}
          {runsOn && (
            <span className="text-text-secondary">
              Runs on{' '}
              <Link to="/machines/$machineId" params={{ machineId: runsOn.machineId }}>
                {runsOn.machineName}
              </Link>
            </span>
          )}
          {findings.map((finding) => (
            <FindingText key={finding} finding={finding} />
          ))}
        </div>
        {owner === 'external' && takeOverProblem === null && (
          <TakeOverButton recordIds={records.map(({ id }) => id)} name={name} />
        )}
        {canChange && <NameActions domainName={domainName} entry={entry} chosen={chosen} />}
      </div>
      {takeOverProblem && owner === 'external' && <div className="mt-1 text-text-secondary">{takeOverProblem}.</div>}
      {records.map((record) => (
        <OutsideChange key={record.id} record={record} />
      ))}
    </li>
  );
}

function NameActions({
  domainName,
  entry: { name, reach, machineId, runsOn, lastMove, records, findings },
  chosen,
}: NameItemProps) {
  const place = withoutDomain(name, domainName);
  const deleteRecords = useDeleteRecords({ name, records, hasOtherAddress: findings.includes('several_entries') });
  const navigate = useNavigate();
  const addTailnetName = () =>
    void navigate({
      to: '/domains/point',
      search: {
        domain: domainName,
        name: tailnetNameOf(place),
        machine: runsOn?.machineId ?? machineId ?? undefined,
        reach: 'tailnet',
        from: chosen,
      },
    });
  const canAddTailnetName = reach === 'internet' && machineId !== null && !place.startsWith('*');
  return (
    <div className="flex items-center gap-2">
      <Link to="/domains/point" search={{ record: records[0]?.id, from: chosen }}>
        Edit
      </Link>
      {lastMove && <PointBackButton move={lastMove} />}
      <Dropdown
        trigger={['click']}
        menu={{
          items: [
            ...(canAddTailnetName
              ? [{ key: 'tailnet', label: 'Add a name for Tailscale only', onClick: addTailnetName }]
              : []),
            { key: 'delete', label: 'Delete', danger: true, onClick: () => void deleteRecords() },
          ],
        }}
      >
        <Button size="small" type="text" icon={<MoreOutlined />} aria-label={`More for ${name}`} />
      </Dropdown>
    </div>
  );
}

/** `photos` becomes `photos-ts`, and the bare domain `ts`. */
function tailnetNameOf(place: string) {
  const [first = '', ...others] = place.split('.');
  return [first ? `${first}-ts` : 'ts', ...others].join('.');
}

function AddressRecord({ record }: { record: ShownRecord }) {
  const { type, content, outside, owners, guest, newAddress, finding } = record;
  const shownOwners = outside ? [] : owners;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2">
      <RecordType type={type} />
      {shownOwners.length === 0 ? (
        <RecordValue type={type} content={content} prio={null} />
      ) : (
        <Typography.Text copyable={{ text: content }} className="font-mono break-all">
          <TimedValue timeText={shownOwners.map(describeOwner).join(' ')}>{content}</TimedValue>
        </Typography.Text>
      )}
      {shownOwners.map(({ machineId, machineName }) => (
        <Link key={machineId} to="/machines/$machineId" params={{ machineId }} search={{ tab: 'addresses' }}>
          {machineName}
        </Link>
      ))}
      {!outside && guest && <span className="text-text-secondary">{guest}</span>}
      {!outside && finding && <FindingText finding={finding} />}
      {newAddress && (
        <span className="text-text-secondary">
          The machine now has <RecordValue type={type} content={newAddress} prio={null} />
        </span>
      )}
    </span>
  );
}

/** What is rarely needed about an address. */
function describeOwner({
  machineName,
  scope,
  label,
  isPrimary,
  reverseNames,
  reverseLookedUpAt,
}: AddressOwner): string {
  const kind = [addressScopeLabels[scope], isPrimary ? 'primary' : 'not primary', label].filter(Boolean).join(', ');
  if (scope !== 'public') return `${machineName}: ${kind}.`;
  const reverse =
    reverseNames === null
      ? 'unknown'
      : `${reverseNames.join(', ') || 'none'}, last looked up ${reverseLookedUpAt ?? ''}`;
  return `${machineName}: ${kind}. Reverse DNS: ${reverse}.`;
}
