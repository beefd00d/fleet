import { Tag, Typography } from 'antd';
import type { MachineHardware, Reading } from '../../server/hardware/describeHardware';

type HealthDisk = MachineHardware['disks'][number];

const joinReadings = (readings: Reading[]) => readings.map(({ label, value }) => `${label} ${value}`).join(' · ');

/** What each disk says about itself. A list, so that it also fits on a phone. */
export function HealthDiskList({ disks }: { disks: HealthDisk[] }) {
  return (
    <ul className="m-0 flex list-none flex-col gap-2 p-0">
      {disks.map((disk) => (
        <DiskItem key={`${disk.name} ${disk.serial ?? ''}`} disk={disk} />
      ))}
    </ul>
  );
}

function DiskItem({ disk }: { disk: HealthDisk }) {
  const { name, size, kind, model, serial, note, isHealthy, readings, selfTest, history } = disk;
  return (
    <li className="rounded-lg border border-border p-3 wrap-anywhere">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-semibold">{name}</span>
        {size && <span className="text-text-secondary">{size}</span>}
        {kind && <Tag>{kind}</Tag>}
        {isHealthy !== null && (
          <Tag color={isHealthy ? 'success' : 'error'}>{isHealthy ? 'Says it is healthy' : 'Says it is failing'}</Tag>
        )}
      </div>
      <div className="mt-1 text-text-secondary">
        {model && <div>{model}</div>}
        {serial && (
          <div>
            Serial number{' '}
            <Typography.Text copyable className="font-mono">
              {serial}
            </Typography.Text>
          </div>
        )}
        {note && <div>{note}</div>}
        {selfTest && <div>{selfTest}</div>}
      </div>
      {readings.length > 0 && (
        <dl className="mt-2 mb-0 flex flex-wrap gap-x-6 gap-y-1">
          {readings.map(({ label, value }) => (
            <div key={label} className="flex gap-2">
              <dt className="text-text-secondary">{label}</dt>
              <dd className="m-0">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {history.length > 1 && (
        <details className="mt-2">
          <summary className="cursor-pointer">The last 30 days</summary>
          <ul className="mt-1 mb-0 max-h-60 list-none overflow-y-auto p-0 text-text-secondary">
            {history.map(({ day, readings: counts }) => (
              <li key={day}>
                {day}: {joinReadings(counts) || 'no counters'}
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}
