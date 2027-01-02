import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Dropdown, Empty, Tag } from 'antd';
import { hideErrorOfLogs, logErrorsQuery, readErrorsOfMachine, showErrorOfLogs } from '../../functions/logs';
import type { MachineErrors } from '../../server/logs/describeErrors';
import { errorCountHours, knownGroupDays, mostErrorGroups, readingMinutes, type IgnoreScope } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';

type Counts = NonNullable<MachineErrors['counts']>;
type Reading = NonNullable<MachineErrors['reading']>;
type Group = Reading['groups'][number];

const systemStart = 'system/';
const nameOfService = (service: string) =>
  service.startsWith(systemStart) ? `${service.slice(systemStart.length)} (system)` : service;
const format = (count: number) => count.toLocaleString('en-US');
const textOfPattern = (pattern: string) => pattern || 'A line without text';

/** The errors in the logs of a machine: how many, and the latest when somebody asks for them. */
export function ErrorsTab({ machineId }: { machineId: string }) {
  const { data: errors } = useSuspenseQuery(logErrorsQuery(machineId));
  const change = useChange();
  if (!errors) return null;
  const { isCollected, counts, isCounting, problem, isReading, readProblem, reading, rules, harmlessLines } = errors;
  if (!isCollected) return <Empty description="Logs are not being collected, because there are no log servers yet" />;
  return (
    <div className="flex flex-col gap-4">
      {problem && (
        <Alert
          type="warning"
          showIcon
          title={counts ? 'The errors could not be counted again' : 'Fleet cannot tell how many errors there are'}
          description={<LinkedText text={problem} />}
        />
      )}
      {counts?.isBehind && (
        <Alert
          type="warning"
          showIcon
          title="New lines have stopped arriving"
          description={`The last one is from ${counts.lastLineAt}. Later errors are missing here.`}
        />
      )}
      {counts && <CountList counts={counts} isCounting={isCounting} />}
      {!counts && !problem && <p className="m-0">Fleet has not counted this machine&apos;s errors yet.</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="primary"
          loading={isReading}
          onClick={() => void change(() => readErrorsOfMachine({ data: { machineId } }))}
        >
          {reading ? 'Read again' : 'Show the latest errors'}
        </Button>
        {reading && (
          <span className="text-text-secondary">
            Read {reading.readAt} from {reading.serverName}
          </span>
        )}
      </div>
      <p className="m-0 text-text-secondary">
        Log lines can contain passwords and other secrets. Fleet reads them only when you press the button, and deletes
        them after {readingMinutes} minutes.
      </p>
      {readProblem && !isReading && (
        <Alert
          type="error"
          showIcon
          title="The errors could not be read"
          description={<LinkedText text={readProblem} />}
        />
      )}
      {reading && (reading.noLinesAfter || reading.linesSince) && (
        <Alert
          type="warning"
          showIcon
          title={`${reading.serverName} does not have all lines of the last ${errorCountHours} hours`}
          description={[
            reading.linesSince && `It has lines only since ${reading.linesSince}.`,
            reading.noLinesAfter && `Nothing has arrived there after ${reading.noLinesAfter}.`,
            'Errors can be missing from this list.',
          ]
            .filter(Boolean)
            .join(' ')}
        />
      )}
      {reading && <GroupList reading={reading} machineId={machineId} />}
      {rules.length > 0 && <RuleList rules={rules} />}
      {harmlessLines.length > 0 && <HarmlessList lines={harmlessLines} />}
    </div>
  );
}

function CountList({ counts, isCounting }: { counts: Counts; isCounting: boolean }) {
  const rows = [
    ['Errors', counts.errors],
    ['Hidden by you', counts.hidden],
    ...(counts.harmless > 0 ? ([['Known to be harmless', counts.harmless]] as const) : []),
    ['Container lines without a level', counts.unclassified],
  ] as const;
  return (
    <section aria-label={`Last ${errorCountHours} hours`}>
      <h3 className="mt-0 mb-2 text-base font-semibold">Last {errorCountHours} hours</h3>
      <dl className="m-0 mb-2 flex flex-wrap gap-x-8 gap-y-2">
        {rows.map(([label, count]) => (
          <div key={label}>
            <dt className="text-text-secondary">{label}</dt>
            <dd className="m-0 text-lg font-semibold">{format(count)}</dd>
          </div>
        ))}
      </dl>
      <p className="m-0 text-text-secondary">
        Counted {counts.countedAt} on {counts.serverName}
        {counts.isOld && ', which is outdated'}.{counts.linesSince && ` It has lines only since ${counts.linesSince}.`}{' '}
        The last line of any kind is from {counts.lastLineAt}. Fleet cannot tell whether a line without a level is an
        error, so it never counts one as an error.{isCounting && ' Fleet is now counting again.'}
      </p>
    </section>
  );
}

function GroupList({ reading: { groups, isMore }, machineId }: { reading: Reading; machineId: string }) {
  if (groups.length === 0) return <Empty description={`No errors to show from the last ${errorCountHours} hours`} />;
  return (
    <section aria-label="Latest errors">
      <h3 className="mt-0 mb-2 text-base font-semibold">Latest errors</h3>
      {isMore && (
        <p className="mt-0 mb-2">
          There are more than {mostErrorGroups} different errors. These are the {mostErrorGroups} latest.
        </p>
      )}
      {groups.some(({ isNew }) => isNew) && (
        <p className="mt-0 mb-2 text-text-secondary">
          New: it did not occur in the {knownGroupDays} days before the last {errorCountHours} hours.
        </p>
      )}
      <ul className="m-0 list-none p-0">
        {groups.map((group) => (
          <GroupItem key={`${group.service} ${group.pattern}`} group={group} machineId={machineId} />
        ))}
      </ul>
    </section>
  );
}

const hideChoices: { key: IgnoreScope; label: string }[] = [
  { key: 'service', label: 'For this service on this machine' },
  { key: 'machine', label: 'For this machine' },
  { key: 'everywhere', label: 'On every machine' },
];

function GroupItem({ group, machineId }: { group: Group; machineId: string }) {
  const change = useChange();
  const { service, pattern, count, firstAt, lastAt, sample, isNew } = group;
  const hide = (scope: IgnoreScope) =>
    void change(() => hideErrorOfLogs({ data: { machineId, service, pattern, scope } }), 'The message is hidden');
  return (
    <li className="border-0 border-t border-solid border-border py-3 first:border-t-0">
      <div className="flex flex-wrap items-center gap-2">
        {isNew && <Tag color="red">New</Tag>}
        {isNew === null && <Tag>Cannot tell if new</Tag>}
        <bdi className="text-text-secondary wrap-anywhere">{nameOfService(service)}</bdi>
        <span>{count === 1 ? 'Once' : `${format(count)} times`}</span>
      </div>
      <bdi className="mt-1 block font-semibold wrap-anywhere whitespace-pre-wrap">{textOfPattern(pattern)}</bdi>
      <div className="mt-1 text-text-secondary">Latest line:</div>
      <bdi className="block font-mono text-xs wrap-anywhere whitespace-pre-wrap">{textOfPattern(sample)}</bdi>
      <div className="mt-1 flex flex-wrap items-center gap-3">
        <span className="text-text-secondary">{count === 1 ? lastAt : `First ${firstAt}, last ${lastAt}`}</span>
        <Dropdown
          trigger={['click']}
          menu={{
            items: hideChoices,
            onClick: ({ key }) => {
              const choice = hideChoices.find((one) => one.key === key);
              if (choice) hide(choice.key);
            },
          }}
        >
          <Button size="small">Hide</Button>
        </Dropdown>
      </div>
    </li>
  );
}

function HarmlessList({ lines }: { lines: MachineErrors['harmlessLines'] }) {
  return (
    <section aria-label="Known to be harmless">
      <h3 className="mt-0 mb-2 text-base font-semibold">Known to be harmless</h3>
      <p className="mt-0 mb-2 text-text-secondary">
        Fleet does not count exactly these lines as errors, on any machine. They stay on the log servers.
      </p>
      <ul className="m-0 list-none p-0">
        {lines.map(({ program, text, reason }) => (
          <li key={program} className="border-0 border-t border-solid border-border py-3 first:border-t-0">
            <span className="text-text-secondary wrap-anywhere">{program} (system)</span>
            <span className="mt-1 block wrap-anywhere">{text}</span>
            <span className="mt-1 block text-text-secondary">{reason}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function RuleList({ rules }: { rules: MachineErrors['rules'] }) {
  const change = useChange();
  return (
    <section aria-label="Hidden messages">
      <h3 className="mt-0 mb-2 text-base font-semibold">Hidden messages</h3>
      <ul className="m-0 list-none p-0">
        {rules.map(({ id, pattern, service, isForAll, hiddenSince }) => (
          <li key={id} className="border-0 border-t border-solid border-border py-3 first:border-t-0">
            <bdi className="block wrap-anywhere whitespace-pre-wrap">{textOfPattern(pattern)}</bdi>
            <div className="mt-1 flex flex-wrap items-center gap-3">
              <span className="text-text-secondary wrap-anywhere">
                {isForAll
                  ? 'On every machine'
                  : service === null
                    ? 'For this machine'
                    : `For ${nameOfService(service)}`}
                , since {hiddenSince}
              </span>
              <Button
                size="small"
                onClick={() =>
                  void change(
                    () => showErrorOfLogs({ data: { ruleId: id } }),
                    'The message counts as an error again. Read the errors again to see it',
                  )
                }
              >
                Show again
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
