import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Form, Input, Popconfirm, Space } from 'antd';
import { useState } from 'react';
import { maxmindQuery, removeKeysOfMaxmind, saveKeysOfMaxmind, testKeysOfMaxmind } from '../../functions/integrations';
import { maxmindKeysSchema, type MaxmindKeys } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';
import { fieldRule, useIsEntered } from '../integrations/savedKeys';
import { LookupPart } from './LookupPart';
import { describeMaxmindKeys } from './lookupStatus';

/** Enters, tests and removes the keys with which Fleet downloads GeoLite2. Optional. A saved license key is never shown. */
export function MaxmindForm() {
  const { data: access } = useSuspenseQuery(maxmindQuery());
  const { state, accountId, check, fallback } = access;
  const [form] = Form.useForm<MaxmindKeys>();
  const isEntered = useIsEntered(form);
  const [busyWith, setBusyWith] = useState<'save' | 'test' | null>(null);
  const change = useChange();
  const save = async (keys: MaxmindKeys) => {
    setBusyWith('save');
    if (await change(() => saveKeysOfMaxmind({ data: keys }), 'MaxMind accepted the license key. Key saved')) {
      form.resetFields();
    }
    setBusyWith(null);
  };
  const test = async () => {
    setBusyWith('test');
    await change(() => testKeysOfMaxmind(), 'MaxMind accepted the license key');
    setBusyWith(null);
  };
  return (
    <LookupPart title="MaxMind keys" name="maxmind" status={describeMaxmindKeys(access)} testedAt={check?.checkedAt}>
      <p className="m-0">
        Optional, and only for GeoLite2. The account is free. Fleet only downloads the database and never sends your
        machines&apos; addresses to MaxMind.
      </p>
      <div>
        <GuideLink to={guideLinks.maxmindKeys}>How to create the license key</GuideLink>
      </div>
      {accountId && (
        <div>
          Account ID: <code>{accountId}</code>
        </div>
      )}
      {state === 'unreadable' && (
        <Alert
          type="error"
          showIcon
          title="Fleet's secret key is missing or has changed. Enter the license key again"
        />
      )}
      {/* While GeoLite2 is chosen, the same problem is above, with what it means. */}
      {fallback.chosen === 'db-ip' &&
        check?.problems.map((problem) => (
          <Alert key={problem} type="warning" showIcon title={<LinkedText text={problem} />} />
        ))}
      <Form form={form} name="maxmind-keys" layout="vertical" onFinish={(keys) => void save(keys)}>
        <Form.Item
          name="accountId"
          label="Account ID"
          validateTrigger="onBlur"
          rules={[fieldRule(maxmindKeysSchema.shape.accountId)]}
        >
          <Input autoComplete="off" inputMode="numeric" />
        </Form.Item>
        <Form.Item
          name="licenseKey"
          label="License key"
          validateTrigger="onBlur"
          rules={[fieldRule(maxmindKeysSchema.shape.licenseKey)]}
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
              title="Remove the license key from Fleet?"
              description="Fleet then deletes its copy of GeoLite2 and uses DB-IP City Lite. Delete the license key at MaxMind too."
              okText="Remove"
              onConfirm={() => void change(() => removeKeysOfMaxmind(), 'License key removed')}
            >
              <Button danger>Remove</Button>
            </Popconfirm>
          )}
        </Space>
      </Form>
    </LookupPart>
  );
}
