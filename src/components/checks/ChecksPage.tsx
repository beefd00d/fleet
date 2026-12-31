import { PageContainer } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Card, Empty, Timeline } from 'antd';
import { checksQuery } from '../../functions/checks';
import type { CheckHistoryEntry } from '../../shared';
import { CheckList } from './CheckList';
import { CheckNowButton } from './CheckNowButton';

/** Everything on all machines that is not as expected, worst first, and what happened before. */
export function ChecksPage() {
  const { data } = useSuspenseQuery(checksQuery());
  const { checks, checkedMachines, history, waiting, isChecking, hasOutsideMachine } = data;
  const nothing =
    checkedMachines > 0
      ? 'Everything is as expected'
      : 'No machine has been checked yet. Fleet checks a machine once it is set up';
  return (
    <PageContainer
      title="Checks"
      content={
        <span className="text-text-secondary">
          Fleet compares each machine with how it should be, and changes nothing by itself. When you did not make a
          change yourself, look at the machine before you accept or repair it.
        </span>
      }
      extra={checkedMachines + waiting.length > 0 && <CheckNowButton isChecking={isChecking} />}
    >
      <div className="flex flex-col gap-4">
        <Card size="small" title="Not as expected">
          {checks.length === 0 ? (
            <Empty description={nothing} />
          ) : (
            <CheckList checks={checks} label="Not as expected" isWithMachine />
          )}
          {waiting.length > 0 && (
            <p className="mb-0 text-text-secondary">Not checked yet: {waiting.map(({ name }) => name).join(', ')}</p>
          )}
          {!hasOutsideMachine && checks.some(({ state }) => state === 'not_checked') && (
            <p className="mb-0">
              Choose a machine that looks from outside in <Link to="/settings/checks">Settings &gt; Checks</Link>.
            </p>
          )}
        </Card>
        <Card size="small" title="History">
          <History entries={history} />
        </Card>
      </div>
    </PageContainer>
  );
}

function History({ entries }: { entries: readonly CheckHistoryEntry[] }) {
  if (entries.length === 0) return <Empty description="No check has found a change yet" />;
  return (
    <Timeline
      className="pt-2"
      items={entries.map(({ id, machineId, machineName, message, actor, at }) => ({
        key: id,
        content: (
          <>
            {machineId && (
              <Link to="/machines/$machineId" params={{ machineId }} search={{ tab: 'checks' }}>
                {machineName}
              </Link>
            )}
            <div className="wrap-anywhere">{message}</div>
            <div className="text-text-secondary">
              {at}, {actor}
            </div>
          </>
        ),
      }))}
    />
  );
}
