import { useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Form, Input, Popconfirm, Space } from 'antd';
import { useEffect, useState } from 'react';
import { dokployQuery, removeKeysOfDokploy, saveKeysOfDokploy, testKeysOfDokploy } from '../../functions/dokploy';
import { jobQuery } from '../../functions/jobs';
import { dokployKeysSchema, type DokployKeys } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';
import { IntegrationCard } from '../integrations/IntegrationCard';
import { describeStatus, fieldRule, useIsEntered } from '../integrations/savedKeys';

const fields = [
  {
    name: 'readKey',
    label: 'Read-only key',
    help: 'Fleet reads Dokploy with it at any time. It must not be able to change anything.',
  },
  {
    name: 'setupKey',
    label: 'Key for setups',
    help: 'Has full access. Fleet uses it only in jobs that you start.',
  },
] as const;

/** Follows the job in which the worker tests the keys, and loads the page again when it has ended. */
function useKeyTest() {
  const queryClient = useQueryClient();
  const [jobId, setJobId] = useState<string | null>(null);
  const { data: job } = useQuery({ ...jobQuery(jobId ?? ''), enabled: jobId !== null });
  const hasEnded = job?.isActive === false;
  const isWorking = hasEnded && job.state === 'succeeded';
  useEffect(() => {
    if (hasEnded) void queryClient.invalidateQueries();
  }, [hasEnded, queryClient]);
  return {
    follow: setJobId,
    isTesting: jobId !== null && !hasEnded,
    isWorking,
    problem: hasEnded && !isWorking ? (job.steps[0]?.note ?? 'The test did not finish') : null,
  };
}

/** Enters, tests and removes the two keys of Dokploy. Saved keys are never shown. */
export function DokployForm() {
  const { data: access } = useSuspenseQuery(dokployQuery());
  const { state, check, panelAddress } = access;
  const [form] = Form.useForm<DokployKeys>();
  const isEntered = useIsEntered(form);
  const change = useChange();
  const { follow, isTesting, isWorking, problem } = useKeyTest();
  useEffect(() => {
    if (isWorking) form.resetFields();
  }, [isWorking, form]);
  const start = async (begin: () => ReturnType<typeof testKeysOfDokploy>) => {
    const result = await change(begin);
    if (result) follow(result.jobId);
  };
  return (
    <div className="flex flex-col gap-4">
      <p className="m-0">
        Dokploy runs your apps. With its API keys, a setup also prepares the machine for Dokploy, and Fleet knows which
        domains Dokploy serves. Create two API keys in{' '}
        {panelAddress ? (
          <a href={panelAddress} target="_blank" rel="noreferrer">
            your Dokploy panel
          </a>
        ) : (
          'your Dokploy panel'
        )}
        , under your profile.
      </p>
      <div>
        <GuideLink to={guideLinks.dokployKeys}>How to create the keys</GuideLink>
      </div>
      {!panelAddress && (
        <Alert
          type="warning"
          showIcon
          title="Fleet does not know where Dokploy is"
          description="Run install.sh again for the Fleet host, as you do for an update. It gives Fleet the address."
        />
      )}
      {state === 'unreadable' && (
        <Alert type="error" showIcon title="Fleet's secret key is missing or has changed. Enter the keys again" />
      )}
      {!problem &&
        check?.problems.map((text) => <Alert key={text} type="warning" showIcon title={<LinkedText text={text} />} />)}
      {problem && <Alert type="error" showIcon title={<LinkedText text={problem} />} />}
      {isWorking && <Alert type="success" showIcon title="Dokploy accepted both keys. Keys saved" />}
      <Form
        form={form}
        name="dokploy-keys"
        layout="vertical"
        onFinish={(keys) => void start(() => saveKeysOfDokploy({ data: keys }))}
      >
        {fields.map(({ name, label, help }) => (
          <Form.Item
            key={name}
            name={name}
            label={label}
            extra={help}
            validateTrigger="onBlur"
            rules={[fieldRule(dokployKeysSchema.shape[name])]}
          >
            <Input.Password autoComplete="new-password" visibilityToggle={false} />
          </Form.Item>
        ))}
        <Space wrap>
          <Button type="primary" htmlType="submit" loading={isTesting} disabled={!isEntered || !panelAddress}>
            {state === 'missing' ? 'Test and save' : 'Test and replace'}
          </Button>
          {state === 'set' && (
            <Button disabled={isTesting || !panelAddress} onClick={() => void start(() => testKeysOfDokploy())}>
              Test the saved keys
            </Button>
          )}
          {state !== 'missing' && (
            <Popconfirm
              title="Remove the keys from Fleet?"
              description="Machines that Dokploy already has stay there. Delete the keys in Dokploy too."
              okText="Remove"
              onConfirm={() => void change(() => removeKeysOfDokploy(), 'Keys removed')}
            >
              <Button danger disabled={isTesting}>
                Remove
              </Button>
            </Popconfirm>
          )}
        </Space>
      </Form>
    </div>
  );
}

/** The same form on the page of the integrations, with its state in the title bar. */
export function DokployCard() {
  const {
    data: { state, check },
  } = useSuspenseQuery(dokployQuery());
  return (
    <IntegrationCard title="Dokploy" name="dokploy" status={describeStatus(state, check)} testedAt={check?.checkedAt}>
      <DokployForm />
    </IntegrationCard>
  );
}
