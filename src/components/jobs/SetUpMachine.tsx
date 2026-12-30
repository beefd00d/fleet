import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Alert, Button, Drawer, Form, Input, InputNumber, Select } from 'antd';
import { useState } from 'react';
import { jobQuery, machineAccessQuery, startHostKeyReading, startSetup } from '../../functions/jobs';
import type { MachinePage } from '../../server/machines/readMachine';
import { defaultSshPort, type Connection } from '../../shared';
import { useChange } from '../common/useChange';
import { firstLoginValues, LoginFields, readLogin, type LoginValues } from './LoginFields';

const pollMilliseconds = 1000;

/** Starts the setup of a machine: where to connect, the fingerprint, and the first login. */
export function SetUpMachine({ machine }: { machine: MachinePage }) {
  const [isOpen, setIsOpen] = useState(false);
  const { data: access } = useSuspenseQuery(machineAccessQuery(machine.id));
  if (!access || access.problem) return null;
  return (
    <>
      <Button type="primary" onClick={() => setIsOpen(true)}>
        Set up
      </Button>
      <Drawer
        title={`Set up ${machine.name ?? 'this machine'}`}
        open={isOpen}
        onClose={() => setIsOpen(false)}
        size={560}
        styles={{ wrapper: { maxWidth: '100vw' } }}
        destroyOnHidden
      >
        <SetupForms machine={machine} />
      </Drawer>
    </>
  );
}

function SetupForms({ machine }: { machine: MachinePage }) {
  const change = useChange();
  const [connection, setConnection] = useState<Connection | null>(null);
  const [readingJobId, setReadingJobId] = useState<string | null>(null);
  const { data: reading } = useQuery({
    ...jobQuery(readingJobId ?? ''),
    enabled: readingJobId !== null,
    refetchInterval: ({ state }) => (state.data?.isActive === false ? false : pollMilliseconds),
  });
  const active = machine.addresses.filter(({ status }) => status === 'active');

  const readFingerprint = async (chosen: Connection) => {
    setConnection(chosen);
    const data = { machineId: machine.id, connection: chosen };
    const result = await change(() => startHostKeyReading({ data }), 'Fleet asks the machine for its fingerprint');
    setReadingJobId(result?.jobId ?? null);
  };
  const isReading = readingJobId !== null && (reading?.isActive ?? true);

  return (
    <>
      <Form<Connection>
        name="connection"
        layout="vertical"
        initialValues={{ addressId: active[0]?.id, port: defaultSshPort, username: 'root' }}
        // Another address has another fingerprint.
        onValuesChange={() => setReadingJobId(null)}
        onFinish={(values) => void readFingerprint(values)}
      >
        <Form.Item name="addressId" label="Address" rules={[{ required: true, message: 'Choose an address' }]}>
          <Select options={active.map(({ id, address }) => ({ value: id, label: address }))} />
        </Form.Item>
        <Form.Item name="port" label="SSH port" rules={[{ required: true, message: 'Enter the port' }]}>
          <InputNumber min={1} max={65_535} precision={0} />
        </Form.Item>
        <Form.Item
          name="username"
          label="User"
          rules={[{ required: true, pattern: /^[a-z_][a-z0-9_-]*$/, message: 'Enter the name of a Linux user' }]}
        >
          <Input autoComplete="off" />
        </Form.Item>
        <Button htmlType="submit" loading={isReading}>
          Read the fingerprint
        </Button>
      </Form>
      {isReading && reading?.state === 'queued' && <p>Waiting for another job to finish.</p>}
      {!isReading && reading && reading.state !== 'succeeded' && (
        <Alert
          className="mt-4"
          type="error"
          showIcon
          title={reading.steps[0]?.note ?? 'The fingerprint could not be read'}
        />
      )}
      {!isReading && reading?.state === 'succeeded' && connection && (
        <LoginForm machine={machine} connection={connection} />
      )}
    </>
  );
}

function LoginForm({ machine, connection }: { machine: MachinePage; connection: Connection }) {
  const change = useChange();
  const navigate = useNavigate();
  // Asked again, because the job has just saved the fingerprint.
  const { data: access, isFetching } = useQuery({ ...machineAccessQuery(machine.id), staleTime: 0 });
  const host = machine.addresses.find(({ id }) => id === connection.addressId)?.address;
  const fingerprint = access?.ways.find(
    (way) => way.host === host && way.port === connection.port && way.username === connection.username,
  )?.fingerprint;
  if (!access || !fingerprint) {
    return isFetching ? null : <Alert className="mt-4" type="error" showIcon title="Read the fingerprint again" />;
  }
  const start = async (values: LoginValues) => {
    const data = {
      machineId: machine.id,
      connection,
      fingerprint,
      login: readLogin(values),
      tryAnyway: values.tryAnyway ?? false,
    };
    const result = await change(() => startSetup({ data }), 'The setup is in the queue');
    if (result) await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
  };
  return (
    <>
      <Alert
        className="my-4"
        type="info"
        showIcon
        title={<span className="break-all">{fingerprint}</span>}
        description={
          'This is the fingerprint of the machine. If your provider shows one, compare them. That matters most with a ' +
          'password, because Fleet sends it to whoever has this fingerprint. Fleet stops if it changes later.'
        }
      />
      <Form<LoginValues>
        name="first-login"
        layout="vertical"
        initialValues={firstLoginValues}
        onFinish={(values) => void start(values)}
      >
        <LoginFields publicKeys={access.publicKeys} refusedLogins={access.refusedLogins} />
        <Button type="primary" htmlType="submit">
          The fingerprint is right, start the setup
        </Button>
      </Form>
    </>
  );
}
