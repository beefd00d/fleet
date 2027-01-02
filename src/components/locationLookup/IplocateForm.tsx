import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Form, Input, Popconfirm, Space } from 'antd';
import { useState } from 'react';
import { iplocateQuery, removeKeyOfIplocate, saveKeyOfIplocate, testKeyOfIplocate } from '../../functions/integrations';
import { iplocateKeySchema, type IplocateKey } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';
import { fieldRule, useIsEntered } from '../integrations/savedKeys';
import { LookupPart } from './LookupPart';
import { describeIplocate } from './lookupStatus';

/** Enters, tests and removes the key with which Fleet looks up addresses. Optional. A saved key is never shown. */
export function IplocateForm() {
  const { data: access } = useSuspenseQuery(iplocateQuery());
  const { state, check } = access;
  const [form] = Form.useForm<IplocateKey>();
  const isEntered = useIsEntered(form);
  const [busyWith, setBusyWith] = useState<'save' | 'test' | null>(null);
  const change = useChange();
  const problem = check?.problems[0];
  const save = async (key: IplocateKey) => {
    setBusyWith('save');
    if (await change(() => saveKeyOfIplocate({ data: key }), 'iplocate.io accepted the key. Key saved')) {
      form.resetFields();
    }
    setBusyWith(null);
  };
  const test = async () => {
    setBusyWith('test');
    await change(() => testKeyOfIplocate(), 'iplocate.io accepted the key');
    setBusyWith(null);
  };
  return (
    <LookupPart title="1. iplocate.io" name="iplocate" status={describeIplocate(access)} testedAt={check?.checkedAt}>
      <p className="m-0">
        Optional. With an API key, Fleet looks up at{' '}
        <a href="https://iplocate.io" target="_blank" rel="noreferrer">
          iplocate.io
        </a>{' '}
        where each public address is, which network it belongs to and which provider hosts it. Fleet sends an address
        when you add it and then once a day, but never the address of a machine at home.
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
          title={<LinkedText text={problem} />}
          description="Until this works again, Fleet uses the fallback database."
        />
      )}
      <Form form={form} name="iplocate-key" layout="vertical" onFinish={(key) => void save(key)}>
        <Form.Item
          name="key"
          label="iplocate.io API key"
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
              description="Fleet also deletes what iplocate.io returned for your addresses. Delete the key at iplocate.io too."
              okText="Remove"
              onConfirm={() => void change(() => removeKeyOfIplocate(), 'Key removed')}
            >
              <Button danger>Remove</Button>
            </Popconfirm>
          )}
        </Space>
      </Form>
    </LookupPart>
  );
}
