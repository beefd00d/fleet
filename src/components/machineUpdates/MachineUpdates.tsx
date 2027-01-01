import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Empty } from 'antd';
import { machineUpdatesQuery } from '../../functions/machineUpdates';
import { trueNasSources, type MachineUpdates as Updates } from '../../shared';
import { Command } from '../common/Command';
import { LinkedText } from '../common/LinkedText';
import { TimedValue } from '../common/TimedValue';
import { AutomaticUpdates } from './AutomaticUpdates';
import { InstallUpdates } from './InstallUpdates';
import { PackageList } from './PackageList';
import { RestartMachine } from './RestartMachine';

type Found = NonNullable<Updates['found']>;

/** What waits on a machine, whether it installs it by itself, and the buttons to do it now. */
export function MachineUpdates({ machineId }: { machineId: string }) {
  const { data: updates } = useSuspenseQuery(machineUpdatesQuery(machineId));
  if (!updates) return null;
  const { found, support, automatic, problem, commands, trueNas } = updates;
  if (trueNas) return <TrueNasVersion trueNas={trueNas} />;
  // apt leaves the held ones alone, whoever asks.
  const installable = (found?.packages ?? []).filter(({ name }) => !found?.heldPackages.includes(name));
  return (
    <>
      <SupportNote support={support} newRelease={found?.newRelease ?? null} />
      {found ? (
        <>
          <Waiting found={found} />
          <Restart machineId={machineId} found={found} />
        </>
      ) : (
        <Empty className="mb-4" description="Fleet has not checked for updates on this machine yet" />
      )}
      {problem ? (
        <p className="mb-4 text-text-secondary">
          <LinkedText text={problem} />.
        </p>
      ) : (
        <div className="mb-4 flex flex-wrap gap-2">
          <InstallUpdates machineId={machineId} scope="security" packages={installable} />
          <InstallUpdates machineId={machineId} scope="all" packages={installable} />
          <RestartMachine machineId={machineId} />
        </div>
      )}
      {commands.map(({ title, text }) => (
        <Command key={title} where={title} text={text} />
      ))}
      {automatic && <AutomaticUpdates machineId={machineId} automatic={automatic} />}
      {found && <LastAutomaticRun found={found} />}
      {found && <PackageList packages={found.packages} />}
      {found && found.heldPackages.length > 0 && (
        <p className="mb-2 break-words">
          Held on the machine, so they are never updated: {found.heldPackages.join(', ')}.
        </p>
      )}
      {found !== null && (found.paidPlanCount ?? 0) > 0 && (
        <p className="mb-2">
          {countOf(found.paidPlanCount ?? 0, 'more security update')} need a paid plan, such as Ubuntu Pro.
        </p>
      )}
    </>
  );
}

/** Fleet never updates TrueNAS, so there is no button. */
function TrueNasVersion({ trueNas }: { trueNas: NonNullable<Updates['trueNas']> }) {
  const { source, version, newVersion, problem, readAt, isCurrent } = trueNas;
  return (
    <section aria-label="TrueNAS version">
      <h3 className="mt-0 mb-2 text-base font-semibold">TrueNAS version</h3>
      {!isCurrent && (
        <Alert
          className="mb-3"
          type="warning"
          showIcon
          title={`Outdated data, read by ${trueNasSources[source]} ${readAt}`}
        />
      )}
      <p className="mt-0 mb-2">
        <TimedValue timeText={`Read ${readAt}`}>{version}</TimedValue>
      </p>
      <p className="mt-0 mb-2 break-words">
        {problem
          ? `It is unknown whether there is a newer version. ${problem}`
          : newVersion
            ? `Version ${newVersion} is available.`
            : 'TrueNAS reports no newer version.'}
      </p>
      <p className="mb-0 text-text-secondary">
        Fleet never updates TrueNAS. Update it in TrueNAS, under System and then Update, and read the release notes
        first.
      </p>
    </section>
  );
}

const countOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

function Waiting({ found }: { found: Found }) {
  const { securityCount, otherCount, areListsOld, listsRefreshedAt, checkedAt } = found;
  const isUnknown = securityCount === null || otherCount === null;
  const counts = isUnknown
    ? 'Fleet does not know which updates are waiting'
    : securityCount + otherCount === 0
      ? 'No updates waiting'
      : `${countOf(securityCount, 'security update')} and ${countOf(otherCount, 'other update')} waiting`;
  // Zero from old lists would look like a machine that has everything.
  const isUnreliable = areListsOld || isUnknown;
  return (
    <section aria-label="Waiting updates" className="mb-4">
      <h3 className="mt-0 mb-2 text-base font-semibold">Waiting updates</h3>
      {isUnreliable ? (
        <Alert
          type="warning"
          showIcon
          title={
            isUnknown
              ? counts
              : 'Fleet cannot tell which updates are waiting, because the package lists are out of date'
          }
          description={
            isUnknown
              ? 'The machine could not list its updates. The previous result is shown below'
              : `${listsRefreshedAt ? `The machine last refreshed them on ${listsRefreshedAt}` : 'It is unknown when the machine last refreshed them'}. According to these lists: ${counts.toLowerCase()}`
          }
        />
      ) : (
        <p className="mb-0">
          <TimedValue timeText={`Checked ${checkedAt}. Package lists from ${listsRefreshedAt ?? 'an unknown time'}`}>
            {counts}
          </TimedValue>
        </p>
      )}
    </section>
  );
}

function Restart({ machineId, found }: { machineId: string; found: Found }) {
  const { restartNeeded, restartNeededSince, restartReasons, hasRestartWindow } = found;
  if (!restartNeeded) return null;
  return (
    <Alert
      className="mb-4"
      type="info"
      showIcon
      title={`This machine needs a restart${restartNeededSince ? `, since ${restartNeededSince}` : ''}`}
      description={
        <span className="break-words">
          {restartReasons.length > 0 && `Because of ${restartReasons.join(', ')}. `}
          {hasRestartWindow ? (
            <>
              Fleet restarts it in its restart window, unless a check found a problem that could keep it from coming
              back. The{' '}
              <Link to="/machines/$machineId" params={{ machineId }} search={{ tab: 'schedules' }}>
                Schedules{' '}
              </Link>{' '}
              tab shows when.
            </>
          ) : (
            'Fleet does not restart it automatically.'
          )}
        </span>
      }
    />
  );
}

function SupportNote({ support, newRelease }: { support: Updates['support']; newRelease: string | null }) {
  const { state, endsOn, systemName, source, outdatedSince } = support;
  const name = systemName ?? 'the system';
  const move =
    'Fleet never upgrades a machine to another release. Set up a new machine and move its services there, or upgrade manually with a snapshot to fall back on';
  return (
    <section aria-label="Operating system support" className="mb-4">
      {state === 'ended' && (
        <Alert
          type="error"
          showIcon
          title={`${name} has had no security updates since ${endsOn}`}
          description={`${move}.`}
        />
      )}
      {state === 'ends_soon' && (
        <Alert type="warning" showIcon title={`Support for ${name} ends on ${endsOn}`} description={`${move}.`} />
      )}
      {state === 'supported' && <p className="mb-0">{`${name} gets security updates until ${endsOn}.`}</p>}
      {state === 'unknown' && systemName && (
        <p className="mb-0">{`Fleet does not know how long ${name} gets security updates.`}</p>
      )}
      {newRelease && (
        <p className="mt-2 mb-0">{`A newer release exists: ${newRelease}.${state === 'supported' ? ` ${move}.` : ''}`}</p>
      )}
      {outdatedSince && (
        <p className="mt-2 mb-0 text-text-secondary">
          These dates were last verified on {outdatedSince}, so they may be out of date. A newer version of Fleet may
          have newer dates.{' '}
          {source && (
            <a href={source} target="_blank" rel="noreferrer">
              Source
            </a>
          )}
        </p>
      )}
    </section>
  );
}

function LastAutomaticRun({ found: { lastAutoRunAt, lastAutoSuccessAt, hasAutoRunFailed } }: { found: Found }) {
  if (!lastAutoRunAt) return <p className="mb-4">No automatic run recorded yet.</p>;
  return (
    <p className="mb-4">
      {hasAutoRunFailed
        ? `The last automatic run, on ${lastAutoRunAt}, failed. ${lastAutoSuccessAt ? `The last successful run was on ${lastAutoSuccessAt}` : 'No successful run is known'}.`
        : `The last automatic run, on ${lastAutoRunAt}, succeeded.`}
    </p>
  );
}
