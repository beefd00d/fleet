import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Form, Input, Popconfirm, Space } from 'antd';
import { useState } from 'react';
import { iplocateQuery, removeKeyOfIplocate, saveKeyOfIplocate, testKeyOfIplocate } from '../../functions/integrations';
import { iplocateKeySchema, type IplocateKey } from '../../shared';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';
import { IntegrationCard, type IntegrationStatus } from './IntegrationCard';
import { describeStatus, fieldRule, useIsEntered } from './savedKeys';

const notWorkingStatus: IntegrationStatus = { color: 'warning', text: 'Not working' };

/** Enters, tests and removes the key with which Fleet looks up addresses. Optional. A saved key is never shown. */
export function IplocateCard() {
  const {
    data: { state, check },
  } = useSuspenseQuery(iplocateQuery());
  const [form] = Form.useForm<IplocateKey>();
  const isEntered = useIsEntered(form);
  const [busyWith, setBusyWith] = useState<'save' | 'test' | null>(null);
  const change = useChange();
  const problem = check?.problems[0];
  const save = async (access: IplocateKey) => {
    setBusyWith('save');
    if (await change(() => saveKeyOfIplocate({ data: access }), 'iplocate.io accepts the key. It is saved')) {
      form.resetFields();
    }
    setBusyWith(null);
  };
  const test = async () => {
    setBusyWith('test');
    await change(() => testKeyOfIplocate(), 'iplocate.io accepts the key');
    setBusyWith(null);
  };
  return (
    <IntegrationCard
      title="iplocate.io"
      name="iplocate"
      status={problem === undefined ? describeStatus(state, check) : notWorkingStatus}
      testedAt={check?.checkedAt}
    >
      <div className="flex flex-col gap-4">
        <p className="m-0">
          Optional. With an API key, Fleet asks{' '}
          <a href="https://iplocate.io" target="_blank" rel="noreferrer">
            iplocate.io
          </a>{' '}
          where the public addresses of your machines are, which network they belong to and which provider hosts them.
          It sends each address when you add it and then once a day, and never those of machines at home. Without a key,
          Fleet finds only the city, with a database of DB-IP on its own machine.
        </p>
        <div>
          <GuideLink to={guideLinks.iplocateKey}>How to create the key</GuideLink>
        </div>
        {state === 'unreadable' && (
          <Alert type="error" showIcon title="Fleet's secret key is missing or has changed. Enter the API key again" />
        )}
        {problem !== undefined && (
          <Alert
            type="warning"
            showIcon
            title={problem}
            description="Until this works again, Fleet finds the city of an address with DB-IP."
          />
        )}
        <Form form={form} name="iplocate-key" layout="vertical" onFinish={(access) => void save(access)}>
          <Form.Item
            name="key"
            label="API key of iplocate.io"
            validateTrigger="onBlur"
            rules={[fieldRule(iplocateKeySchema.shape.key)]}
          >
            <Input.Password autoComplete="new-password" visibilityToggle={false} />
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
                Test the saved key
              </Button>
            )}
            {state !== 'missing' && (
              <Popconfirm
                title="Remove the key from Fleet?"
                description="Fleet also forgets what iplocate.io said about your addresses. Delete the key at iplocate.io too."
                okText="Remove"
                onConfirm={() => void change(() => removeKeyOfIplocate(), 'The key is removed')}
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
