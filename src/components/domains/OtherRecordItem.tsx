import { Tag } from 'antd';
import type { OtherRecord } from '../../shared';
import { CopyableText } from '../common/CopyableText';
import { OutsideChange } from './OutsideChange';
import { RecordValue } from './RecordValue';
import { TakeOverButton } from './TakeOverButton';

/** A record that does not point at an address. */
export function OtherRecordItem({ record }: { record: OtherRecord }) {
  const { id, type, name, content, prio, owner, isMachineName, isReadOnly, isForEmail } = record;
  return (
    <li className="rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Tag>{type}</Tag>
          <strong>
            <CopyableText text={name} />
          </strong>
          {isMachineName && <Tag>Name of the machine</Tag>}
          {isForEmail && <Tag color="gold">Email</Tag>}
          {owner === 'external' && <Tag>{isReadOnly ? 'Never changed by Fleet' : 'Not managed by Fleet'}</Tag>}
        </div>
        {owner === 'external' && !isReadOnly && <TakeOverButton recordIds={[id]} name={name} />}
      </div>
      <div className="mt-2">
        <RecordValue type={type} content={content} prio={prio} />
      </div>
      <OutsideChange record={record} />
    </li>
  );
}
