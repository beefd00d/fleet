import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Form, Input, Popconfirm, Space, Typography } from 'antd';
import { useState } from 'react';
import { porkbunQuery, removeKeysOfPorkbun, saveKeysOfPorkbun, testKeysOfPorkbun } from '../../functions/integrations';
import { porkbunKeysSchema, type PorkbunKeys } from '../../shared';
import { CopyableAddress } from '../common/CopyableAddress';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';
import { IntegrationCard } from './IntegrationCard';
import { describeStatus, fieldRule, useIsEntered } from './savedKeys';

const keysPage = 'https://porkbun.com/account/api';

const fields = [
  { name: 'apiKey', label: 'API key', placeholder: 'pk1_...' },
  { name: 'secretKey', label: 'Secret key', placeholder: 'sk1_...' },
] as const;

/** Enters, tests and removes the keys with which Fleet creates DNS records. Saved keys are never shown. */
export function PorkbunForm() {
  const { data: access } = useSuspenseQuery(porkbunQuery());
  const { state, check, baseDomain } = access;
  const [form] = Form.useForm<PorkbunKeys>();
  const isEntered = useIsEntered(form);
  const [busyWith, setBusyWith] = useState<'save' | 'test' | null>(null);
  const change = useChange();
  const save = async (keys: PorkbunKeys) => {
    setBusyWith('save');
    if (await change(() => saveKeysOfPorkbun({ data: keys }), 'Porkbun accepted the keys. Keys saved')) {
      form.resetFields();
    }
    setBusyWith(null);
  };
  const test = async () => {
    setBusyWith('test');
    await change(() => testKeysOfPorkbun(), 'Tested');
    setBusyWith(null);
  };
  return (
    <div className="flex flex-col gap-4">
      <p className="m-0">
        Fleet creates your machines&apos; names and changes other DNS records at Porkbun. Create a key on{' '}
        <a href={keysPage} target="_blank" rel="noreferrer">
          Porkbun&apos;s API key page{' '}
        </a>
        , with only the DNS permission. The key must cover every domain whose records Fleet should manage, and{' '}
        {baseDomain ? <code>{baseDomain}</code> : 'the domain of your machines'} is one of them. You choose which of
        them Fleet may change on the <Link to="/domains">Domains</Link> page.
      </p>
      <div>
        <GuideLink to={guideLinks.porkbunKeys}>How to create the key</GuideLink>
      </div>
      {state === 'unreadable' && (
        <Alert type="error" showIcon title="Fleet's secret key is missing or has changed. Enter the keys again" />
      )}
      {check?.problems.map((problem) => (
        <Alert key={problem} type="warning" showIcon title={<LinkedText text={problem} />} />
      ))}
      {check?.seenFrom && (
        <Typography.Text type="secondary">
          Porkbun sees Fleet at <CopyableAddress address={check.seenFrom} />. Restrict the key to this address at
          Porkbun, so nobody else can use it.
        </Typography.Text>
      )}
      <Form form={form} name="porkbun-keys" layout="vertical" onFinish={(keys) => void save(keys)}>
        {fields.map(({ name, label, placeholder }) => (
          <Form.Item
            key={name}
            name={name}
            label={label}
            validateTrigger="onBlur"
            rules={[fieldRule(porkbunKeysSchema.shape[name])]}
          >
            <Input.Password placeholder={placeholder} autoComplete="new-password" visibilityToggle={false} />
          </Form.Item>
        ))}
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
              Test the saved keys
            </Button>
          )}
          {state !== 'missing' && (
            <Popconfirm
              title="Remove the keys from Fleet?"
              description="Existing records stay. Delete the key at Porkbun too."
              okText="Remove"
              onConfirm={() => void change(() => removeKeysOfPorkbun(), 'Keys removed')}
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
export function PorkbunCard() {
  const {
    data: { state, check },
  } = useSuspenseQuery(porkbunQuery());
  return (
    <IntegrationCard title="Porkbun" name="porkbun" status={describeStatus(state, check)} testedAt={check?.checkedAt}>
      <PorkbunForm />
    </IntegrationCard>
  );
}
