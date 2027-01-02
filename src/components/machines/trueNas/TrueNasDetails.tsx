import { Alert, Progress, Tag } from 'antd';
import type { ReactNode } from 'react';
import type { TrueNasReading } from '../../../server/trueNas/describeTrueNas';
import { isPoolFaulted, trueNasSources } from '../../../shared';
import { unknownText } from '../machineText';

const bytesPerGigabyte = 1024 ** 3;
const gigabytesPerTerabyte = 1024;
const hundredPercent = 100;

type Data = TrueNasReading['data'];

/** Everything here comes from TrueNAS, also through Pulse, which can have been taken over, so it is only ever shown as text. */
export function TrueNasDetails({ reading: { source, data, readAt } }: { reading: TrueNasReading }) {
  return (
    <>
      {data.notRead.length > 0 && (
        <Alert
          type="warning"
          showIcon
          title={`${trueNasSources[source]} did not return everything`}
          description={
            <ul className="m-0 ps-5">
              {data.notRead.map((text) => (
                <li key={text} className="break-words">
                  {text}
                </li>
              ))}
            </ul>
          }
        />
      )}
      <Entries title="Pools" entries={data.pools} none="No pools">
        {(pool) => <Pool key={pool.name} pool={pool} />}
      </Entries>
      <Entries title="Alerts" entries={data.alerts} none="TrueNAS has no alerts">
        {({ id, level, text, since }) => (
          <Entry
            key={id}
            name={text}
            tag={level}
            isGood={calmLevels.includes(level)}
            note={since && `Since ${since}`}
          />
        )}
      </Entries>
      <Entries title="Disks" entries={data.disks} none="No disks found">
        {(disk) => (
          <Entry
            key={`${disk.pool} ${disk.name} ${disk.serial}`}
            name={disk.name}
            tag={disk.status ?? 'Not in a pool'}
            isGood={disk.status === null || goodStates.includes(disk.status)}
            note={[
              disk.sizeBytes === null ? null : sizeText(disk.sizeBytes),
              disk.model,
              disk.serial && `Serial number ${disk.serial}`,
              disk.pool && `Pool ${disk.pool}`,
              `Temperature ${disk.temperature === null ? 'unknown' : `${disk.temperature} °C`}`,
              disk.errorCount ? `${disk.errorCount} errors` : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          />
        )}
      </Entries>
      <Entries title="Replications" entries={data.replications} none="No replications are set up">
        {({ id, name, isEnabled, state, problem, endedAt }) => (
          <Entry
            key={id}
            name={name}
            tag={isEnabled ? (state ?? unknownText) : 'Off'}
            isGood={!isEnabled || state !== 'ERROR'}
            note={[endedAt && `Last change ${endedAt}`, problem].filter(Boolean).join('. ')}
          />
        )}
      </Entries>
      <Entries
        title="Stopped services"
        entries={data.stoppedServices}
        none="All services that should be running are running"
      >
        {(name) => (
          <Entry key={name} name={name} tag="Stopped" isGood={false} note="It is set to start automatically" />
        )}
      </Entries>
      <Entries title="Apps" entries={data.apps} none="No apps are installed">
        {({ name, state, hasUpdate }) => (
          <Entry
            key={name}
            name={name}
            tag={state}
            isGood={state !== 'CRASHED'}
            note={hasUpdate ? 'Update available' : null}
          />
        )}
      </Entries>
      <Entries title="Virtual machines" entries={data.virtualMachines} none="No virtual machines">
        {({ name, state }) => <Entry key={name} name={name} tag={state} isGood note={null} />}
      </Entries>
      <System data={data} />
      <p className="m-0 text-text-secondary">
        Read by {trueNasSources[source]} {readAt}.
      </p>
    </>
  );
}

const goodStates: readonly string[] = ['ONLINE', 'AVAIL', 'INUSE'];
const calmLevels: readonly string[] = ['INFO', 'NOTICE'];

function sizeText(bytes: number) {
  const gigabytes = bytes / bytesPerGigabyte;
  return gigabytes < gigabytesPerTerabyte
    ? `${gigabytes.toFixed(1)} GB`
    : `${(gigabytes / gigabytesPerTerabyte).toFixed(1)} TB`;
}
const sizeOrUnknown = (bytes: number | null) => (bytes === null ? unknownText : sizeText(bytes));

function System({ data }: { data: Data }) {
  const values: [label: string, text: string][] = [
    ['Version', data.version],
    ['Running since', data.startedAt ?? unknownText],
    [
      'CPU',
      data.cpuPercent === null ? unknownText : `${Math.round(data.cpuPercent)}% of ${data.threads ?? '?'} threads`,
    ],
    ['RAM, without the cache', `${sizeOrUnknown(data.memoryUsedBytes)} of ${sizeOrUnknown(data.memoryTotalBytes)}`],
    ['RAM used as ZFS cache', sizeOrUnknown(data.cacheBytes)],
  ];
  return (
    <section aria-label="System">
      <h3 className="mt-0 mb-2 text-base font-semibold">System</h3>
      <dl className="m-0 grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
        {values.map(([label, text]) => (
          <div key={label}>
            <dt className="text-text-secondary">{label}</dt>
            <dd className="m-0 break-words">{text}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

interface EntriesProps<One> {
  title: string;
  /** Null when TrueNAS did not give them. */
  entries: One[] | null;
  none: string;
  children: (entry: One) => ReactNode;
}

function Entries<One>({ title, entries, none, children }: EntriesProps<One>) {
  return (
    <section aria-label={title}>
      <h3 className="mt-0 mb-2 text-base font-semibold">{title}</h3>
      {entries === null || entries.length === 0 ? (
        <p className="m-0 text-text-secondary">{entries === null ? 'Not read' : none}.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">{entries.map(children)}</ul>
      )}
    </section>
  );
}

interface EntryProps {
  name: string;
  /** In words. The color is only a help. */
  tag: string;
  isGood: boolean;
  /** The strongest style, for what may have lost data. */
  isWorst?: boolean;
  note: string | null;
  children?: ReactNode;
}

function Entry({ name, tag, isGood, isWorst = false, note, children }: EntryProps) {
  return (
    <li className="rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 font-semibold wrap-anywhere">{name}</span>
        {/* The color of an error is too dark a text on itself. */}
        <Tag
          color={isGood ? 'default' : 'error'}
          variant={isWorst ? 'solid' : 'filled'}
          {...(isWorst && { className: 'text-container!' })}
        >
          {tag}
        </Tag>
      </div>
      {note && <div className="mt-1 wrap-anywhere text-text-secondary">{note}</div>}
      {children}
    </li>
  );
}

function Pool({ pool }: { pool: NonNullable<Data['pools']>[number] }) {
  const { name, status, isHealthy, isBoot, usedBytes, sizeBytes, detail, running } = pool;
  const percent = usedBytes === null || !sizeBytes ? null : Math.floor((usedBytes * hundredPercent) / sizeBytes);
  return (
    <Entry
      name={isBoot ? `${name} (TrueNAS system)` : name}
      tag={status === 'ONLINE' && !isHealthy ? 'ONLINE, not healthy' : status}
      isGood={status === 'ONLINE' && isHealthy}
      isWorst={isPoolFaulted(pool)}
      note={[
        `${sizeOrUnknown(usedBytes)} of ${sizeOrUnknown(sizeBytes)}`,
        running && `${running.name} running${running.percent === null ? '' : `, ${running.percent}% done`}`,
        detail,
      ]
        .filter(Boolean)
        .join('. ')}
    >
      {percent !== null && <Progress aria-label={`Used space of ${name}`} percent={percent} size="small" />}
    </Entry>
  );
}
