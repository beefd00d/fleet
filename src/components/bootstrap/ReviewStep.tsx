import { useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Alert, Button, Descriptions, Space, Tag } from 'antd';
import { useState } from 'react';
import { rolesQuery } from '../../functions/catalog';
import { startSetup } from '../../functions/jobs';
import type { MachinePage } from '../../server/machines/readMachine';
import type { Login, SetupPlan } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { NamesPreview } from '../dns/NamesPreview';
import type { ConnectionAnswers } from './ConnectionForm';
import { useLoginStart } from './useLoginStart';

const serverWarning =
  'The setup changes the firewall, SSH, packages and Docker, and restarts the machine. Anything running there now can stop working.';

const loginTexts: Record<Login['method'], string> = {
  password: 'with the password you entered',
  fleet_key: "with Fleet's key",
  tailscale_ssh: 'with Tailscale SSH',
};

interface ReviewStepProps {
  machine: MachinePage;
  plan: SetupPlan;
  answers: ConnectionAnswers;
  fingerprint: string;
  onBack: () => void;
}

/** Everything that will happen, before anything on the machine changes. */
export function ReviewStep({ machine, plan, answers, fingerprint, onBack }: ReviewStepProps) {
  const [isStarting, setIsStarting] = useState(false);
  const { data: roles } = useSuspenseQuery(rolesQuery());
  const navigate = useNavigate();
  const startLogin = useLoginStart();
  const { connection, login, address } = answers;

  const start = async () => {
    setIsStarting(true);
    try {
      const data = { machineId: machine.id, connection, fingerprint, login };
      const result = await startLogin(startSetup, data, 'The setup is in the queue');
      if (result) await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
    } finally {
      setIsStarting(false);
    }
  };

  return (
    <>
      <Alert
        className="mb-6"
        type="success"
        showIcon
        title="The login works, and Fleet can set up this machine"
      />
      <Descriptions
        size="small"
        column={1}
        bordered
        className="mb-6"
        items={[
          { key: 'machine', label: 'Machine', children: `${machine.name ?? ''} (${machine.identifier ?? '-'})` },
          { key: 'role', label: 'Role', children: roles.find(({ id }) => id === machine.primaryRoleId)?.name ?? '-' },
          { key: 'location', label: 'Location', children: machine.city ?? '-' },
          { key: 'address', label: 'Connects to', children: `${address.address}, port ${connection.port}` },
          { key: 'login', label: 'Logs in as', children: `${connection.username}, ${loginTexts[login.method]}` },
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
        title="Only for a new or wiped machine"
        description={plan.warning ?? serverWarning}
      />
      <h3 className="mt-0 mb-2 text-base font-semibold">What Fleet will do</h3>
      <ol className="m-0 mb-6 flex list-none flex-col gap-3 p-0" aria-label="Steps">
        {plan.steps.map(({ key, title, effect, skipped }, index) => (
          <li key={key} className="flex gap-3">
            <span className="w-6 shrink-0 text-end text-text-secondary">{index + 1}.</span>
            <div className="min-w-0 break-words">
              <strong>{title}</strong> {skipped && <Tag>Skipped</Tag>}
              <div className="text-text-secondary"><LinkedText text={skipped ?? effect} /></div>
              {key === 'dns' && !skipped && (
                <div className="mt-3">
                  <NamesPreview
                    machineId={machine.id}
                    newIdentifier={null}
                    consequence="The setup stops at this step until this is resolved."
                  />
                  <div className="mt-3 text-text-secondary">
                    Before this step, the setup looks for public addresses on the machine. A public address that Fleet does not know yet can add an A or AAAA record to this list, and the first one also adds the identifier&apos;s DNS name.
                  </div>
                </div>
              )}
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
        If a step fails, Fleet stops there and says why. You can close this page while the setup runs.
      </p>
      <Space wrap>
        <Button disabled={isStarting} onClick={onBack}>
          Change the connection
        </Button>
        <Button type="primary" disabled={isStarting} onClick={() => void start()}>
          Set up {machine.name}
        </Button>
      </Space>
    </>
  );
}
