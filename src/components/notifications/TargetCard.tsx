import { Alert, Button, Form, Input, Popconfirm, Space } from 'antd';
import { useState } from 'react';
import {
  removeNotificationTarget,
  saveNotificationTarget,
  testNotificationTarget,
  type ShownTarget,
} from '../../functions/notifications';
import { notificationAddressSchemas, notificationFormatLabels, type NotificationFormat } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { IntegrationCard } from '../integrations/IntegrationCard';
import { describeStatus, fieldRule, useIsEntered } from '../integrations/savedKeys';

const explanations: Readonly<Record<NotificationFormat, string>> = {
  webhook:
    'Fleet sends JSON with id, kind, severity, machine, title, body and createdAt. The same id never means two messages.',
  ntfy: 'Choose a long, random topic, because whoever knows it can read the messages. Subscribe to it in the ntfy app.',
  discord:
    'In Discord, open the settings of a channel, then Integrations > Webhooks, and copy the address of a new one.',
};
const placeholders: Readonly<Record<NotificationFormat, string>> = {
  webhook: 'https://...',
  ntfy: 'https://ntfy.sh/...',
  discord: 'https://discord.com/api/webhooks/...',
};

/** Enters, tests and removes one address. What was saved is never shown. */
export function TargetCard({ target: { format, state, problem, testedAt } }: { target: ShownTarget }) {
  const label = notificationFormatLabels[format];
  const [form] = Form.useForm<{ address: string }>();
  const isEntered = useIsEntered(form);
  const [busyWith, setBusyWith] = useState<'save' | 'test' | null>(null);
  const change = useChange();
  const save = async ({ address }: { address: string }) => {
    setBusyWith('save');
    const saved = await change(
      () => saveNotificationTarget({ data: { format, address } }),
      'The test message is sent, and the address is saved',
    );
    if (saved) form.resetFields();
    setBusyWith(null);
  };
  const test = async () => {
    setBusyWith('test');
    await change(() => testNotificationTarget({ data: { format } }), 'The test message is sent');
    setBusyWith(null);
  };
  return (
    <IntegrationCard
      title={label}
      name={format}
      status={describeStatus(state, testedAt === null ? null : { problems: problem ? [problem] : [] })}
      testedAt={testedAt}
    >
      <div className="flex flex-col gap-4">
        <div>{explanations[format]}</div>
        {state === 'unreadable' && (
          <Alert
            type="error"
            showIcon
            title="Fleet's secret key is missing or has changed. Enter all addresses for notifications again"
          />
        )}
        {problem && <Alert type="warning" showIcon title={<LinkedText text={problem} />} />}
        <Form form={form} name={`notifications-${format}`} layout="vertical" onFinish={(values) => void save(values)}>
          <Form.Item
            name="address"
            label={`Address for ${label}`}
            validateTrigger="onBlur"
            rules={[fieldRule(notificationAddressSchemas[format])]}
          >
            <Input.Password placeholder={placeholders[format]} autoComplete="new-password" visibilityToggle={false} />
          </Form.Item>
          <Space wrap>
            <Button
              type="primary"
              htmlType="submit"
              loading={busyWith === 'save'}
              disabled={!isEntered || busyWith === 'test'}
            >
              {state === 'missing' ? 'Test and save' : 'Test and replace'}
            </Button>
            {state === 'set' && (
              <Button loading={busyWith === 'test'} disabled={busyWith === 'save'} onClick={() => void test()}>
                Send a test message
              </Button>
            )}
            {state !== 'missing' && (
              <Popconfirm
                title={state === 'unreadable' ? 'Remove all addresses for notifications?' : 'Remove this address?'}
                description="Fleet sends nothing there any more."
                okText="Remove"
                onConfirm={() => void change(() => removeNotificationTarget({ data: { format } }), 'It is removed')}
              >
                <Button danger>Remove</Button>
              </Popconfirm>
            )}
          </Space>
        </Form>
      </div>
    </IntegrationCard>
  );
}
