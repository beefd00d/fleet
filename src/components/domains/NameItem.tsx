import { Link } from '@tanstack/react-router';
import { Alert, Tag } from 'antd';
import { addressScopeLabels, type AddressOwner, type PointedName, type ShownRecord } from '../../shared';
import { TimedValue } from '../common/TimedValue';
import { CopyableText } from '../common/CopyableText';
import { DeleteButton } from './DeleteButton';
import { OutsideChange } from './OutsideChange';
import { PointBackButton } from './PointBackButton';
import { RecordValue } from './RecordValue';
import { withoutDomain } from './recordText';
import { TakeOverButton } from './TakeOverButton';

/** One name with its A and AAAA records, and the machine that has each address. */
export function NameItem({ domainName, entry }: { domainName: string; entry: PointedName }) {
  const { name, owner, isMachineName, reach, runsOn, records, warnings, takeOverProblem } = entry;
  const canChange = owner === 'fleet' && !isMachineName && records.every(({ outside }) => outside === null);
  return (
    <li className="rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <strong>
            <CopyableText text={name} />
          </strong>
          {reach === 'tailnet' && <Tag color="purple">Tailscale only</Tag>}
          {isMachineName && <Tag>Name of the machine</Tag>}
          {owner === 'external' && <Tag>Not managed by Fleet</Tag>}
        </div>
        {owner === 'external' && takeOverProblem === null && (
          <TakeOverButton recordIds={records.map(({ id }) => id)} name={name} />
        )}
        {canChange && <NameActions domainName={domainName} entry={entry} />}
      </div>
      {runsOn && (
        <div className="mt-1 text-text-secondary">
          The service runs on{' '}
          <Link to="/machines/$machineId" params={{ machineId: runsOn.machineId }}>
            {runsOn.machineName}
          </Link>
          . Visitors reach it through the machine below.
        </div>
      )}
      <ul className="m-0 mt-2 flex list-none flex-col gap-2 p-0">
        {records.map((record) => (
          <AddressRecord key={record.id} record={record} />
        ))}
      </ul>
      {warnings.map((warning) => (
        <Alert key={warning} className="mt-2" type="warning" showIcon title={warning} />
      ))}
      {takeOverProblem && owner === 'external' && <div className="mt-2 text-text-secondary">{takeOverProblem}.</div>}
    </li>
  );
}

function NameActions({
  domainName,
  entry: { name, reach, machineId, runsOn, lastMove, records },
}: {
  domainName: string;
  entry: PointedName;
}) {
  const place = withoutDomain(name, domainName);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Link to="/domains/$name/point" params={{ name: domainName }} search={{ record: records[0]?.id }}>
        Edit
      </Link>
      {lastMove && <PointBackButton move={lastMove} />}
      <DeleteButton name={name} records={records} />
      {reach === 'internet' && machineId && !place.startsWith('*') && (
        <Link
          to="/domains/$name/point"
          params={{ name: domainName }}
          search={{ name: tailnetNameOf(place), machine: runsOn?.machineId ?? machineId, reach: 'tailnet' }}
        >
          Add a name for Tailscale only
        </Link>
      )}
    </div>
  );
}

/** `photos` becomes `photos-ts`, and the bare domain `ts`. */
function tailnetNameOf(place: string) {
  const [first = '', ...others] = place.split('.');
  return [first ? `${first}-ts` : 'ts', ...others].join('.');
}

function AddressRecord({ record }: { record: ShownRecord }) {
  const { type, content, prio, outside, owners, guest, newAddress, warnings } = record;
  return (
    <li>
      <div className="flex flex-wrap items-center gap-2">
        <Tag>{type}</Tag>
        <RecordValue type={type} content={content} prio={prio} />
        {!outside && owners.map((owner) => <OwnerText key={owner.machineId} owner={owner} />)}
        {!outside && guest && <span className="text-text-secondary">{guest}</span>}
      </div>
      {newAddress && (
        <Alert
          className="mt-2"
          type="warning"
          showIcon
          title={
            <>
              The machine has another address now: <RecordValue type={type} content={newAddress} prio={null} />
            </>
          }
        />
      )}
      <OutsideChange record={record} />
      {warnings.map((warning) => (
        <Alert key={warning} className="mt-2" type="warning" showIcon title={warning} />
      ))}
    </li>
  );
}

function OwnerText({ owner }: { owner: AddressOwner }) {
  const { machineId, machineName, scope, label, isPrimary, reverseNames, reverseLookedUpAt } = owner;
  const kind = [addressScopeLabels[scope], isPrimary ? 'primary' : 'not primary', label].filter(Boolean).join(', ');
  return (
    <span className="wrap-anywhere">
      <Link to="/machines/$machineId" params={{ machineId }} search={{ tab: 'addresses' }}>
        {machineName}
      </Link>{' '}
      <span className="text-text-secondary">
        ({kind})
        {scope === 'public' && (
          <>
            {' '}
            Reverse DNS:{' '}
            {reverseNames === null ? (
              'unknown'
            ) : (
              <TimedValue timeText={`Last looked up ${reverseLookedUpAt ?? ''}`}>
                {reverseNames.join(', ') || 'none'}
              </TimedValue>
            )}
          </>
        )}
      </span>
    </span>
  );
}
