import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Form, Input, Popconfirm, Space } from 'antd';
import { useState } from 'react';
import {
  removeClientOfTailscale,
  saveClientOfTailscale,
  tailscaleQuery,
  testClientOfTailscale,
} from '../../functions/integrations';
import { tailscaleClientSchema, type TailscaleClient } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';
import { IntegrationCard } from './IntegrationCard';
import { describeStatus, fieldRule, useIsEntered } from './savedKeys';
import { TailscaleRule } from './TailscaleRule';

const clientsPage = 'https://login.tailscale.com/admin/settings/oauth';

/** Enters, tests and removes the client with which new machines join the tailnet. Its secret is never shown. */
export function TailscaleForm() {
  const { data: access } = useSuspenseQuery(tailscaleQuery());
  const { state, clientId, source, check } = access;
  const [form] = Form.useForm<TailscaleClient>();
  const isEntered = useIsEntered(form);
  const [busyWith, setBusyWith] = useState<'save' | 'test' | null>(null);
  const change = useChange();
  const save = async (client: TailscaleClient) => {
    setBusyWith('save');
    if (await change(() => saveClientOfTailscale({ data: client }), 'Tailscale accepted the client. Client saved')) {
      form.resetFields();
    }
    setBusyWith(null);
  };
  const test = async () => {
    setBusyWith('test');
    await change(() => testClientOfTailscale(), 'Tested');
    setBusyWith(null);
  };
  return (
    <div className="flex flex-col gap-4">
      <div>
        <p className="mt-0 mb-2">
          New machines join your tailnet with an auth key that Fleet creates for each of them, and Fleet reads which
          devices are online. For this it needs an OAuth client. Create one on{' '}
          <a href={clientsPage} target="_blank" rel="noreferrer">
            Tailscale&apos;s OAuth clients page{' '}
          </a>{' '}
          with:
        </p>
        <ul className="m-0 list-disc ps-5">
          <li>
            <strong>Auth Keys: Write</strong>, with the tag <code>tag:server</code>
          </li>
          <li>
            <strong>Devices, Core: Read</strong>, to see which machines are online and when a key expires. Without it,
            Fleet can still add machines
          </li>
        </ul>
      </div>
      <div>
        <GuideLink to={guideLinks.tailscaleClient}>How to create the client</GuideLink>
      </div>
      {clientId && (
        <div>
          Client ID: <code className="break-all">{clientId}</code>
        </div>
      )}
      {source === 'installer' && (
        <Alert
          type="info"
          showIcon
          title="This client comes from the installer settings. A client that you enter here replaces it"
        />
      )}
      {state === 'unreadable' && (
        <Alert type="error" showIcon title="Fleet's secret key is missing or has changed. Enter the client again" />
      )}
      {check?.problems.map((problem) => (
        <Alert key={problem} type="warning" showIcon title={<LinkedText text={problem} />} />
      ))}
      {check?.notes.map((note) => (
        <Alert key={note} type="info" showIcon title={<LinkedText text={note} />} />
      ))}
      <Form form={form} name="tailscale-client" layout="vertical" onFinish={(client) => void save(client)}>
        <Form.Item
          name="clientId"
          label="Client ID"
          validateTrigger="onBlur"
          rules={[fieldRule(tailscaleClientSchema.shape.clientId)]}
        >
          <Input autoComplete="off" />
        </Form.Item>
        <Form.Item
          name="clientSecret"
          label="Client secret"
          validateTrigger="onBlur"
          rules={[fieldRule(tailscaleClientSchema.shape.clientSecret)]}
        >
          <Input.Password placeholder="tskey-client-..." autoComplete="new-password" visibilityToggle={false} />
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
              Test the saved client
            </Button>
          )}
          {(source === 'entered' || state === 'unreadable') && (
            <Popconfirm
              title="Remove the client from Fleet?"
              description="Machines on the tailnet stay there. Delete the client at Tailscale too. If the installer settings have a client, Fleet uses that again."
              okText="Remove"
              onConfirm={() => void change(() => removeClientOfTailscale(), 'Client removed')}
            >
              <Button danger>Remove</Button>
            </Popconfirm>
          )}
        </Space>
      </Form>
      <TailscaleRule />
    </div>
  );
}

/** The same form on the page of the integrations, with its state in the title bar. */
export function TailscaleCard() {
  const {
    data: { state, check },
  } = useSuspenseQuery(tailscaleQuery());
  return (
    <IntegrationCard
      title="Tailscale"
      name="tailscale"
      status={describeStatus(state, check)}
      testedAt={check?.checkedAt}
    >
      <TailscaleForm />
    </IntegrationCard>
  );
}
