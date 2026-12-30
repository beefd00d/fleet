import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Alert, App, Button, Descriptions, Space, Tag } from 'antd';
import { useState } from 'react';
import { rolesQuery } from '../../functions/catalog';
import { machineAccessQuery, startSetup } from '../../functions/jobs';
import type { MachinePage } from '../../server/machines/readMachine';
import { refusedLoginMinutes, refusedLoginsBeforeWarning, type SetupPlan } from '../../shared';
import { useChange } from '../common/useChange';
import type { ConnectionAnswers } from './ConnectionForm';

const usualRefusalsBeforeBan = 5;

interface ReviewStepProps {
  machine: MachinePage;
  plan: SetupPlan;
  answers: ConnectionAnswers;
  loginText: string;
  fingerprint: string;
  onBack: () => void;
}

/** Everything that will happen, before anything does. Only the button here sends a login to Fleet. */
export function ReviewStep({ machine, plan, answers, loginText, fingerprint, onBack }: ReviewStepProps) {
  const [isStarting, setIsStarting] = useState(false);
  const { data: roles } = useSuspenseQuery(rolesQuery());
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const change = useChange();
  const confirmTryAnyway = useConfirmTryAnyway();
  const { connection, login, host } = answers;

  const start = async () => {
    setIsStarting(true);
    try {
      // Asked now, because another page or job may have been refused in the meantime.
      const access = await queryClient
        .query({ ...machineAccessQuery(machine.id), staleTime: 0 })
        .catch(() => null);
      const refusedLogins = access?.refusedLogins ?? 0;
      const isWarned = refusedLogins >= refusedLoginsBeforeWarning;
      if (isWarned && !(await confirmTryAnyway(refusedLogins))) return;
      const result = await change(
        () => startSetup({ data: { machineId: machine.id, connection, fingerprint, login, tryAnyway: isWarned } }),
        'The setup has started',
      );
      if (result) await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
    } finally {
      setIsStarting(false);
    }
  };

  return (
    <>
      <Descriptions
        size="small"
        column={1}
        bordered
        className="mb-6"
        items={[
          { key: 'machine', label: 'Machine', children: `${machine.name ?? ''} (${machine.identifier ?? '-'})` },
          { key: 'role', label: 'Role', children: roles.find(({ id }) => id === machine.primaryRoleId)?.name ?? '-' },
          { key: 'location', label: 'Location', children: machine.city ?? '-' },
          { key: 'address', label: 'Connects to', children: `${host}, port ${connection.port}` },
          { key: 'login', label: 'Logs in as', children: `${connection.username}, ${loginText}` },
          {
            key: 'fingerprint',
            label: 'Fingerprint',
            children: <span className="font-mono break-all">{fingerprint}</span>,
          },
        ]}
      />
      <Alert
        className="mb-6"
        type="warning"
        showIcon
        title="Only for a new machine, or one that was wiped"
        description="The setup changes the firewall, SSH, the packages and Docker, and restarts the machine. Whatever runs there now can stop working."
      />
      <h3 className="mt-0 mb-2 text-base font-semibold">What Fleet will do</h3>
      <ol className="m-0 mb-6 flex list-none flex-col gap-3 p-0" aria-label="Steps">
        {plan.steps.map(({ key, title, effect, skipped }, index) => (
          <li key={key} className="flex gap-3">
            <span className="w-6 shrink-0 text-end text-text-secondary">{index + 1}.</span>
            <div className="min-w-0 break-words">
              <strong>{title}</strong> {skipped && <Tag>Skipped</Tag>}
              <div className="text-text-secondary">{skipped ?? effect}</div>
            </div>
          </li>
        ))}
      </ol>
      <section aria-label="What cannot be undone">
        <h3 className="mt-0 mb-2 text-base font-semibold">What cannot be undone</h3>
        <ul className="m-0 mb-6 list-disc ps-5">
          {plan.permanent.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      </section>
      <p className="mb-4 text-text-secondary">
        When a step fails, Fleet stops there and says why. You can close the page while it works.
      </p>
      <Space wrap>
        <Button disabled={isStarting} onClick={onBack}>
          Back
        </Button>
        <Button type="primary" loading={isStarting} onClick={() => void start()}>
          Set up {machine.name}
        </Button>
      </Space>
    </>
  );
}

/** Too many refused logins can get Fleet's address banned, and the machine then looks dead. */
function useConfirmTryAnyway() {
  const { modal } = App.useApp();
  return (refusedLogins: number): Promise<boolean> =>
    new Promise((resolve) => {
      modal.confirm({
        title: `The machine refused ${refusedLogins} logins in the last ${refusedLoginMinutes} minutes`,
        content: `Another refused login could get Fleet's address banned. Many servers ban after ${usualRefusalsBeforeBan}. Check the user and the password or key first.`,
        okText: 'Try anyway',
        cancelText: 'Cancel',
        onOk: () => resolve(true),
        onCancel: () => resolve(false),
      });
    });
}
