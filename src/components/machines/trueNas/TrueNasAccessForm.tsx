import { Link } from '@tanstack/react-router';
import { Alert, Button, Form, Input, InputNumber, Popconfirm, Select, Space } from 'antd';
import { useState } from 'react';
import { readTrueNasNow, removeAccessToTrueNas, saveAccessToTrueNas } from '../../../functions/trueNas';
import type { TrueNasPage } from '../../../server/trueNas/describeTrueNas';
import { httpsPort, saveTrueNasAccessSchema, type TrueNasAccessInput } from '../../../shared';
import { useChange } from '../../common/useChange';
import { GuideLink } from '../../guides/GuideLink';
import { guideLinks } from '../../guides/guideLinks';
import { fieldRule } from '../../integrations/savedKeys';

type Entered = Omit<TrueNasAccessInput, 'machineId'>;
const { shape } = saveTrueNasAccessSchema;

/** An extra beside Pulse: the address, the user and the key. The key is never shown again. */
export function TrueNasAccessForm({ machineId, page }: { machineId: string; page: TrueNasPage }) {
  const { access, addresses, isReading } = page;
  const [form] = Form.useForm<Entered>();
  const [isSaving, setIsSaving] = useState(false);
  const change = useChange();
  const save = async (entered: Entered) => {
    setIsSaving(true);
    const isSaved = await change(
      () => saveAccessToTrueNas({ data: { machineId, ...entered } }),
      'Saved. Fleet reads TrueNAS within a minute',
    );
    if (isSaved) form.resetFields(['apiKey']);
    setIsSaving(false);
  };
  return (
    <section aria-label="Optional: an API key for Fleet">
      <h3 className="mt-0 mb-2 text-base font-semibold">Optional: an API key for Fleet</h3>
      <p className="mt-0 mb-3">
        You do not need this if Pulse reads the system. With its own key, Fleet also queries TrueNAS directly, and shows
        whether a newer version of TrueNAS is available, which processor it has, and replications that are off or never
        ran. The key is then stored in Fleet, which goes beyond Fleet&apos;s original spec.{' '}
        <GuideLink to={guideLinks.trueNasKey}>How to do this</GuideLink>
      </p>
      {access.state === 'set' && (
        <p className="mt-0 mb-3 break-words">
          Fleet queries{' '}
          <code>
            {access.address}:{access.port}
          </code>{' '}
          as the user <code>{access.username}</code>.
        </p>
      )}
      {access.state === 'unreadable' && (
        <Alert
          className="mb-3"
          type="error"
          showIcon
          title="The API key cannot be decrypted. Fleet's secret key is missing or has changed. Enter the API key again"
        />
      )}
      {addresses.length === 0 ? (
        <Alert
          type="info"
          showIcon
          title={
            <>
              This machine has no IPv4 address yet. Add one on the{' '}
              <Link to="/machines/$machineId" params={{ machineId }} search={{ tab: 'addresses' }}>
                Addresses{' '}
              </Link>{' '}
              tab first
            </>
          }
        />
      ) : (
        <Form
          form={form}
          name="truenas-access"
          layout="vertical"
          initialValues={{
            address: access.address && addresses.includes(access.address) ? access.address : addresses[0],
            port: access.port ?? httpsPort,
            username: access.username ?? undefined,
          }}
          onFinish={(entered) => void save(entered)}
        >
          <Form.Item name="address" label="Address" rules={[fieldRule(shape.address)]}>
            <Select options={addresses.map((address) => ({ value: address, label: address }))} />
          </Form.Item>
          <Form.Item
            name="port"
            label="Port"
            extra="The HTTPS port of its web interface."
            validateTrigger="onBlur"
            rules={[fieldRule(shape.port)]}
          >
            <InputNumber className="w-32" controls={false} />
          </Form.Item>
          <Form.Item
            name="username"
            label="User"
            extra="The user that the key belongs to, with only the Readonly Admin role."
            validateTrigger="onBlur"
            rules={[fieldRule(shape.username)]}
          >
            <Input autoComplete="off" autoCapitalize="none" />
          </Form.Item>
          <Form.Item name="apiKey" label="API key" validateTrigger="onBlur" rules={[fieldRule(shape.apiKey)]}>
            <Input.Password autoComplete="new-password" visibilityToggle={false} />
          </Form.Item>
          <Space wrap>
            <Button type="primary" htmlType="submit" loading={isSaving}>
              {access.state === 'missing' ? 'Save' : 'Replace'}
            </Button>
            {access.state === 'set' && (
              <Button
                loading={isReading}
                onClick={() => void change(() => readTrueNasNow(), 'Fleet reads TrueNAS within a minute')}
              >
                Read now
              </Button>
            )}
            {access.state !== 'missing' && (
              <Popconfirm
                title="Remove the API key?"
                description="Fleet also deletes the data it read with the key. Delete the key in TrueNAS as well."
                okText="Remove"
                onConfirm={() => void change(() => removeAccessToTrueNas({ data: { machineId } }), 'API key removed')}
              >
                <Button danger>Remove</Button>
              </Popconfirm>
            )}
          </Space>
        </Form>
      )}
    </section>
  );
}
