import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Form, Input, Popconfirm, Space, Typography } from 'antd';
import { useState } from 'react';
import {
  heartbeatQuery,
  removeHeartbeatAddress,
  saveHeartbeatAddress,
  testHeartbeatAddress,
} from '../../functions/integrations';
import { heartbeatAddressSchema } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';
import { IntegrationCard } from './IntegrationCard';
import { describeStatus, fieldRule, useIsEntered } from './savedKeys';

/** Enters, tests and removes the address that Fleet signals to. A saved address is never shown. */
export function HeartbeatForm() {
  const {
    data: { state, check, interval, lastSentAt, problem },
  } = useSuspenseQuery(heartbeatQuery());
  const [form] = Form.useForm<{ address: string }>();
  const isEntered = useIsEntered(form);
  const [busyWith, setBusyWith] = useState<'save' | 'test' | null>(null);
  const change = useChange();
  const save = async ({ address }: { address: string }) => {
    setBusyWith('save');
    const saved = await change(
      () => saveHeartbeatAddress({ data: { address } }),
      'The test signal arrived. Ping URL saved',
    );
    if (saved) form.resetFields();
    setBusyWith(null);
  };
  const test = async () => {
    setBusyWith('test');
    await change(() => testHeartbeatAddress(), 'The test signal arrived');
    setBusyWith(null);
  };
  // A problem of the schedule is newer than the last test, or the same one.
  const problems = problem === null ? (check?.problems ?? []) : [problem];
  return (
    <div className="flex flex-col gap-4">
      <p className="m-0">
        If the Fleet host is down, Fleet cannot send any notifications. So Fleet regularly sends a signal to an external
        service, such as{' '}
        <a href="https://healthchecks.io" target="_blank" rel="noreferrer">
          healthchecks.io
        </a>
        , and that service alerts you when the signals stop.
      </p>
      <div>
        <GuideLink to={guideLinks.heartbeat}>How to create the check</GuideLink>
      </div>
      {state === 'unreadable' && (
        <Alert type="error" showIcon title="Fleet's secret key is missing or has changed. Enter the address again" />
      )}
      {state !== 'missing' && interval === null && (
        <Alert
          type="warning"
          showIcon
          title={
            <>
              Fleet sends no signals, because the schedule is off. Turn it on in{' '}
              <Link to="/settings/schedules">Settings &gt; Schedules</Link>
            </>
          }
        />
      )}
      {problems.map((text) => (
        <Alert key={text} type="warning" showIcon title={<LinkedText text={text} />} />
      ))}
      {lastSentAt && <Typography.Text type="secondary">Last signal: {lastSentAt}</Typography.Text>}
      <Form form={form} name="heartbeat" layout="vertical" onFinish={(values) => void save(values)}>
        <Form.Item
          name="address"
          label="Ping URL"
          validateTrigger="onBlur"
          rules={[fieldRule(heartbeatAddressSchema)]}
          extra={`Fleet sends one ${interval ?? 'every minute'}. Set the check's period there to the same interval and its grace time to 5 minutes, because an update stops Fleet for a few minutes.`}
        >
          <Input.Password placeholder="https://hc-ping.com/..." autoComplete="new-password" visibilityToggle={false} />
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
              Send a test signal
            </Button>
          )}
          {state !== 'missing' && (
            <Popconfirm
              title="Remove this ping URL?"
              description="You will no longer be alerted when Fleet is down. Also pause or delete the check at the external service, or it will raise an alarm."
              okText="Remove"
              onConfirm={() => void change(() => removeHeartbeatAddress(), 'Ping URL removed')}
            >
              <Button danger>Remove</Button>
            </Popconfirm>
          )}
        </Space>
      </Form>
    </div>
  );
}

/** The same form on the page of the integrations, with its state in the title bar. */
export function HeartbeatCard() {
  const {
    data: { state, check, problem },
  } = useSuspenseQuery(heartbeatQuery());
  const shownCheck = check && problem !== null ? { problems: [problem] } : check;
  return (
    <IntegrationCard
      title="Heartbeat"
      name="heartbeat"
      status={describeStatus(state, shownCheck)}
      testedAt={check?.checkedAt}
    >
      <HeartbeatForm />
    </IntegrationCard>
  );
}
