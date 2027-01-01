import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Empty } from 'antd';
import { machineChecksQuery, startFirewallChecks } from '../../functions/checks';
import { checkAreas } from '../../shared';
import { useChange } from '../common/useChange';
import { CheckList } from './CheckList';
import { CheckNowButton } from './CheckNowButton';

/** The tab **Checks** of a machine: what is not as expected, and below it everything that is. */
export function MachineCheckList({ machineId, isTrueNas }: { machineId: string; isTrueNas: boolean }) {
  const { data } = useSuspenseQuery(machineChecksQuery(machineId));
  const change = useChange();
  const { isChecked, checks, isFirewallSkipped, isChecking } = data;
  // The look at the address of a home can find something on a gateway that is not set up yet.
  if (!isChecked && checks.length === 0)
    return (
      <Empty
        description={
          isTrueNas
            ? 'Fleet checks TrueNAS once Pulse reads it. The tab TrueNAS says how'
            : 'Fleet checks this machine once it is set up'
        }
      />
    );
  const right = checks.filter(({ state }) => state === 'ok');
  const others = checks.filter(({ state }) => state !== 'ok');
  // Checks that cannot run keep the time of their last answer.
  const [last] = right;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        {isChecked && <CheckNowButton machineId={machineId} isChecking={isChecking} />}
        {last && <span className="text-text-secondary">Last checked {last.checkedAt}</span>}
      </div>
      {isFirewallSkipped && (
        <Alert
          type="info"
          showIcon
          title="Fleet does not check the firewall of this machine, because it only monitors it"
          action={
            <Button
              size="small"
              onClick={() =>
                void change(
                  () => startFirewallChecks({ data: { machineId } }),
                  'Fleet checks its firewall from the next check on',
                )
              }
            >
              Check it too
            </Button>
          }
        />
      )}
      {checks.length === 0 && <Empty description="This machine has not been checked yet" />}
      {others.length > 0 && <CheckList checks={others} label="Not as expected" />}
      {right.length > 0 && (
        <section aria-label="As expected">
          <h3 className="mt-0 mb-2 text-base">As expected</h3>
          <ul className="m-0 grid list-none gap-x-6 gap-y-2 p-0 sm:grid-cols-2">
            {right.map(({ key, area, title, accepted }) => (
              <li key={key} className="min-w-0 wrap-anywhere">
                <span className="text-text-secondary">{checkAreas[area]}:</span> {title}
                {accepted?.by === 'owner' && (
                  <div className="text-text-secondary">
                    Accepted on {accepted.at}: {accepted.reason}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
