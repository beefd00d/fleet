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
        <Empty className="mb-4" description="Fleet has not looked for updates on this machine yet" />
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
          Held back on the machine, so nothing updates them: {found.heldPackages.join(', ')}.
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
    <section aria-label="Version of TrueNAS">
      <h3 className="mt-0 mb-2 text-base font-semibold">Version of TrueNAS</h3>
      {!isCurrent && (
        <Alert
          className="mb-3"
          type="warning"
          showIcon
          title={`Old data, read by ${trueNasSources[source]} ${readAt}`}
        />
      )}
      <p className="mt-0 mb-2">
        <TimedValue timeText={`Read ${readAt}`}>{version}</TimedValue>
      </p>
      <p className="mt-0 mb-2 break-words">
        {problem
          ? `It is not known whether there is a newer version. ${problem}`
          : newVersion
            ? `Version ${newVersion} is there to install.`
            : 'TrueNAS knows no newer version.'}
      </p>
      <p className="mb-0 text-text-secondary">
        Fleet never updates TrueNAS. Do it there, under System and then Update, and read its release notes first.
      </p>
    </section>
  );
}

const countOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

function Waiting({ found }: { found: Found }) {
  const { securityCount, otherCount, areListsOld, listsRefreshedAt, checkedAt } = found;
  const isUnknown = securityCount === null || otherCount === null;
  const counts = isUnknown
    ? 'Fleet does not know what waits'
    : securityCount + otherCount === 0
      ? 'No updates wait'
      : `${countOf(securityCount, 'security update')} and ${countOf(otherCount, 'other update')} wait`;
  // Zero from old lists would look like a machine that has everything.
  const isUnreliable = areListsOld || isUnknown;
  return (
    <section aria-label="Waiting updates" className="mb-4">
      <h3 className="mt-0 mb-2 text-base font-semibold">Waiting updates</h3>
      {isUnreliable ? (
        <Alert
          type="warning"
          showIcon
          title={isUnknown ? counts : 'Fleet cannot say what waits, because the package lists are old'}
          description={
            isUnknown
              ? 'The machine could not list its updates. What it said before is below'
              : `${listsRefreshedAt ? `The machine refreshed them last on ${listsRefreshedAt}` : 'It is not known when the machine refreshed them last'}. By these lists: ${counts.toLowerCase()}`
          }
        />
      ) : (
        <p className="mb-0">
          <TimedValue timeText={`Looked at ${checkedAt}. Package lists of ${listsRefreshedAt ?? 'an unknown time'}`}>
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
              back. The tab{' '}
              <Link to="/machines/$machineId" params={{ machineId }} search={{ tab: 'schedules' }}>
                Schedules
              </Link>{' '}
              says when.
            </>
          ) : (
            'Fleet does not restart it by itself.'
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
    'Fleet never moves a machine to another release. Set up a new machine and move its services there, or upgrade by hand with a snapshot to go back to';
  return (
    <section aria-label="Support of the system" className="mb-4">
      {state === 'ended' && (
        <Alert
          type="error"
          showIcon
          title={`${name} gets no security updates since ${endsOn}`}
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
          These dates were last compared on {outdatedSince}, so they can be out of date. A newer version of Fleet can
          have newer ones.{' '}
          {source && (
            <a href={source} target="_blank" rel="noreferrer">
              Where they come from
            </a>
          )}
        </p>
      )}
    </section>
  );
}

function LastAutomaticRun({ found: { lastAutoRunAt, lastAutoSuccessAt, hasAutoRunFailed } }: { found: Found }) {
  if (!lastAutoRunAt) return <p className="mb-4">No automatic run is known yet.</p>;
  return (
    <p className="mb-4">
      {hasAutoRunFailed
        ? `The last automatic run, on ${lastAutoRunAt}, failed. ${lastAutoSuccessAt ? `The last one that worked was on ${lastAutoSuccessAt}` : 'None that worked is known'}.`
        : `The last automatic run was on ${lastAutoRunAt} and worked.`}
    </p>
  );
}
