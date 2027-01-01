import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Form, Input, Popconfirm, Space } from 'antd';
import { useState } from 'react';
import { serviceHealthQuery } from '../../functions/monitoring';
import { pulseQuery, readPulseNow, removeAccessToPulse, saveAccessToPulse } from '../../functions/pulse';
import { pulseAccessSchema, type PulseAccess } from '../../shared';
import { Command } from '../common/Command';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { IntegrationCard, type IntegrationStatus } from './IntegrationCard';
import { fieldRule, useIsEntered } from './savedKeys';

const installerCommand = './bootstrap/install.sh --pulse root@<address of the Fleet host>';

const addressFields = [
  { name: 'address', label: 'Address for Fleet', help: 'The address at which Fleet reaches Pulse.' },
  {
    name: 'agentAddress',
    label: 'Address for the machines',
    help: 'The address their agents report to, over Tailscale.',
  },
] as const;
const tokenFields = [
  { name: 'readToken', label: 'Read token', help: 'Needs only the monitoring:read scope.' },
  {
    name: 'setupToken',
    label: 'Token for adding machines',
    help: 'Needs the scopes settings:read, settings:write, agent:report and docker:report. Fleet uses it to create a separate token for each agent.',
  },
] as const;

function usePulseState() {
  const { data: access } = useSuspenseQuery(pulseQuery());
  const { data: services } = useSuspenseQuery(serviceHealthQuery());
  const health = services.find(({ key }) => key === 'pulse');
  return { access, health };
}

function PulseForm() {
  const { access, health } = usePulseState();
  const { state, source, address, agentAddress } = access;
  const [form] = Form.useForm<PulseAccess>();
  const isEntered = useIsEntered(form);
  const [busyWith, setBusyWith] = useState<'save' | 'read' | null>(null);
  const change = useChange();
  const save = async (entered: PulseAccess) => {
    setBusyWith('save');
    if (await change(() => saveAccessToPulse({ data: entered }), 'Saved. Fleet tests it within a minute')) {
      form.resetFields();
    }
    setBusyWith(null);
  };
  const read = async () => {
    setBusyWith('read');
    await change(() => readPulseNow(), 'Fleet reads Pulse within a minute');
    setBusyWith(null);
  };
  return (
    <div className="flex flex-col gap-4">
      <div>
        <p className="mt-0 mb-2">
          Pulse watches CPU, RAM, disks, traffic and containers. The installer sets it up on the Fleet host and gives
          Fleet access, so you do not need to enter anything here. It asks for an API key from your Dokploy panel:
        </p>
        <Command where="On your workstation, in the Fleet folder" text={installerCommand} />
      </div>
      {address && (
        <ul className="m-0 list-disc ps-5">
          <li>
            Fleet reads <code className="break-all">{address}</code>
          </li>
          <li>
            Machines report to <code className="break-all">{agentAddress}</code>
          </li>
        </ul>
      )}
      {source === 'installer' && (
        <Alert
          type="info"
          showIcon
          title="This access was set up by the installer. Access that you enter here replaces it"
        />
      )}
      {state === 'unreadable' && (
        <Alert
          type="error"
          showIcon
          title="The access cannot be decrypted. Fleet's secret key is missing or has changed. Enter it again, or run the installer again"
        />
      )}
      {state === 'set' && health?.problem && (
        <Alert type="warning" showIcon title={<LinkedText text={health.problem} />} />
      )}
      <Form form={form} name="pulse-access" layout="vertical" onFinish={(entered) => void save(entered)}>
        {addressFields.map(({ name, label, help }) => (
          <Form.Item
            key={name}
            name={name}
            label={label}
            extra={help}
            validateTrigger="onBlur"
            rules={[fieldRule(pulseAccessSchema.shape[name])]}
          >
            <Input placeholder="https://pulse.example.ts.net" autoComplete="off" />
          </Form.Item>
        ))}
        {tokenFields.map(({ name, label, help }) => (
          <Form.Item
            key={name}
            name={name}
            label={label}
            extra={help}
            validateTrigger="onBlur"
            rules={[fieldRule(pulseAccessSchema.shape[name])]}
          >
            <Input.Password autoComplete="new-password" visibilityToggle={false} />
          </Form.Item>
        ))}
        <Space wrap>
          <Button
            type="primary"
            htmlType="submit"
            loading={busyWith === 'save'}
            disabled={!isEntered || busyWith === 'read'}
          >
            {state === 'missing' ? 'Save' : 'Replace'}
          </Button>
          {state === 'set' && (
            <Button loading={busyWith === 'read'} disabled={busyWith === 'save'} onClick={() => void read()}>
              Read now
            </Button>
          )}
          {(source === 'entered' || state === 'unreadable') && (
            <Popconfirm
              title="Remove the access that you entered?"
              description="Delete the tokens in Pulse too. If the installer set up access, Fleet uses that again."
              okText="Remove"
              onConfirm={() => void change(() => removeAccessToPulse(), 'Access removed')}
            >
              <Button danger>Remove</Button>
            </Popconfirm>
          )}
        </Space>
      </Form>
    </div>
  );
}

function describeState(
  state: PulseAccessState,
  health: { lastSuccessAt: string | null; problem: string | null } | undefined,
): IntegrationStatus {
  if (state === 'missing') return { color: 'default', text: 'Not set' };
  if (state === 'unreadable') return { color: 'error', text: 'Cannot be decrypted' };
  if (health?.problem) return { color: 'warning', text: 'Needs attention' };
  return health?.lastSuccessAt ? { color: 'success', text: 'Working' } : { color: 'default', text: 'Not read yet' };
}
type PulseAccessState = ReturnType<typeof usePulseState>['access']['state'];

export function PulseCard() {
  const { access, health } = usePulseState();
  return (
    <IntegrationCard
      title="Pulse"
      name="pulse"
      status={describeState(access.state, health)}
      testedAt={access.state === 'set' ? health?.lastSuccessAt : null}
    >
      <PulseForm />
    </IntegrationCard>
  );
}
