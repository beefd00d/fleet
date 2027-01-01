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
import { useSettingForm } from '../common/useSettingForm';
import { IntegrationCard } from '../integrations/IntegrationCard';
import { describeStatus, fieldRule } from '../integrations/savedKeys';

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

interface Typed {
  address: string;
}
const toTyped = (address: string): Typed => ({ address });

/** One address, which is saved like every other setting. Only a saved one can be tested. */
export function TargetCard({ target: { format, state, address, problem, testedAt } }: { target: ShownTarget }) {
  const label = notificationFormatLabels[format];
  const schema = notificationAddressSchemas[format];
  const { form, isChanged, isSaving, submit } = useSettingForm({
    saved: address,
    toTyped,
    save: ({ seen, value }) => saveNotificationTarget({ data: { seen, target: { format, address: value } } }),
    success: 'Saved. Send a test message to see whether it arrives',
  });
  const [isTesting, setIsTesting] = useState(false);
  const change = useChange();
  const test = async () => {
    setIsTesting(true);
    await change(() => testNotificationTarget({ data: { format } }), 'The test message is sent');
    setIsTesting(false);
  };
  const remove = async () => {
    // Also what was typed, or the form would still hold it against the address that is gone.
    if (await change(() => removeNotificationTarget({ data: { format } }), 'It is removed')) {
      form.setFieldsValue(toTyped(''));
    }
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
        <Form
          form={form}
          name={`notifications-${format}`}
          layout="vertical"
          initialValues={toTyped(address)}
          onFinish={(typed) => void submit(typed, schema.parse(typed.address))}
        >
          <Form.Item
            name="address"
            label={`Address for ${label}`}
            validateTrigger="onBlur"
            rules={[fieldRule(schema)]}
            extra={state === 'set' && isChanged && 'Save the address before you send a test message to it.'}
          >
            <Input placeholder={placeholders[format]} inputMode="url" autoComplete="off" spellCheck={false} />
          </Form.Item>
          <Space wrap>
            <Button type="primary" htmlType="submit" loading={isSaving} disabled={!isChanged || isTesting}>
              Save
            </Button>
            {state === 'set' && (
              <Button loading={isTesting} disabled={isChanged || isSaving} onClick={() => void test()}>
                Send a test message
              </Button>
            )}
            {state !== 'missing' && (
              <Popconfirm
                title={state === 'unreadable' ? 'Remove all addresses for notifications?' : 'Remove this address?'}
                description="Fleet sends nothing there any more."
                okText="Remove"
                onConfirm={() => void remove()}
              >
                <Button danger disabled={isSaving}>
                  Remove
                </Button>
              </Popconfirm>
            )}
          </Space>
        </Form>
      </div>
    </IntegrationCard>
  );
}
