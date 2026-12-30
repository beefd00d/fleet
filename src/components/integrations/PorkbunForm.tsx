import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Form, Input, Popconfirm, Space, Typography } from 'antd';
import { useState } from 'react';
import { porkbunQuery, removeKeysOfPorkbun, saveKeysOfPorkbun, testKeysOfPorkbun } from '../../functions/integrations';
import { porkbunKeysSchema, type PorkbunKeys, type SavedKeysState } from '../../shared';
import { CopyableAddress } from '../common/CopyableAddress';
import { useChange } from '../common/useChange';
import { IntegrationCard, type IntegrationStatus } from './IntegrationCard';

const keysPage = 'https://porkbun.com/account/api';

const statusWithoutTest: Record<SavedKeysState, IntegrationStatus> = {
  missing: { color: 'default', text: 'Not set' },
  unreadable: { color: 'error', text: 'Cannot be opened' },
  set: { color: 'default', text: 'Not tested' },
};
const workingStatus: IntegrationStatus = { color: 'success', text: 'Working' };
const problemStatus: IntegrationStatus = { color: 'warning', text: 'Needs attention' };

const fields = [
  { name: 'apiKey', label: 'API key', placeholder: 'pk1_...' },
  { name: 'secretKey', label: 'Secret key', placeholder: 'sk1_...' },
] as const;

/** Enters, tests and removes the keys with which Fleet creates DNS records. Saved keys are never shown. */
export function PorkbunForm() {
  const { data: access } = useSuspenseQuery(porkbunQuery());
  const { state, check, baseDomain } = access;
  const [form] = Form.useForm<PorkbunKeys>();
  const [busyWith, setBusyWith] = useState<'save' | 'test' | null>(null);
  const change = useChange();
  const save = async (keys: PorkbunKeys) => {
    setBusyWith('save');
    if (await change(() => saveKeysOfPorkbun({ data: keys }), 'Porkbun accepts the keys. They are saved')) {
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
        Fleet creates the names of your machines in DNS at Porkbun. Create a key on{' '}
        <a href={keysPage} target="_blank" rel="noreferrer">
          Porkbun&apos;s page for API keys
        </a>
        , with the DNS permission only. The key has to cover every domain whose records Fleet should manage. Today Fleet
        uses it only for {baseDomain ? <code>{baseDomain}</code> : 'the domain of your machines'}, where the names of
        your machines are.
      </p>
      {state === 'unreadable' && (
        <Alert type="error" showIcon title="Fleet's secret key is missing or has changed. Enter the keys again" />
      )}
      {check?.problems.map((problem) => (
        <Alert key={problem} type="warning" showIcon title={problem} />
      ))}
      {check?.seenFrom && (
        <Typography.Text type="secondary">
          Porkbun sees Fleet at <CopyableAddress address={check.seenFrom} />. Limit the key to this address there, so
          that nobody else can use it.
        </Typography.Text>
      )}
      <Form form={form} name="porkbun-keys" layout="vertical" onFinish={(keys) => void save(keys)}>
        {fields.map(({ name, label, placeholder }) => (
          <Form.Item
            key={name}
            name={name}
            label={label}
            validateTrigger="onBlur"
            rules={[
              {
                validator: (_rule, value: unknown) => {
                  const result = porkbunKeysSchema.shape[name].safeParse(value ?? '');
                  return result.success
                    ? Promise.resolve()
                    : Promise.reject(new Error(result.error.issues[0]?.message));
                },
              },
            ]}
          >
            <Input.Password placeholder={placeholder} autoComplete="new-password" visibilityToggle={false} />
          </Form.Item>
        ))}
        <Space wrap>
          <Button type="primary" htmlType="submit" loading={busyWith === 'save'} disabled={busyWith === 'test'}>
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
              description="Records that exist stay. Delete the key at Porkbun too."
              okText="Remove"
              onConfirm={() => void change(() => removeKeysOfPorkbun(), 'The keys are removed')}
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
  const status =
    state === 'set' && check ? (check.problems.length === 0 ? workingStatus : problemStatus) : statusWithoutTest[state];
  return (
    <IntegrationCard title="Porkbun" status={status} testedAt={check?.checkedAt} statusTestId="porkbun-state">
      <PorkbunForm />
    </IntegrationCard>
  );
}
