import { Link } from '@tanstack/react-router';
import { Alert, Tag } from 'antd';
import { addressScopeLabels, type AddressOwner, type PointedName, type ShownRecord } from '../../shared';
import { TimedValue } from '../common/TimedValue';
import { CopyableText } from '../common/CopyableText';
import { OutsideChange } from './OutsideChange';
import { RecordValue } from './RecordValue';
import { TakeOverButton } from './TakeOverButton';

/** One name with its A and AAAA records, and the machine that has each address. */
export function NameItem({ entry }: { entry: PointedName }) {
  const { name, owner, isMachineName, reach, runsOn, records, warnings, takeOverProblem } = entry;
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
