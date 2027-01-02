import { Button, Descriptions, Form, InputNumber, Progress } from 'antd';
import { saveSizeOfSftp } from '../../functions/sftp';
import type { SftpStorage } from '../../server/sftp/describeSftp';
import { formatBytes, sftpCapacitySchema } from '../../shared';
import { schemaRule } from '../common/schemaRule';
import { useChange } from '../common/useChange';

interface StorageDetailsProps {
  machineId: string;
  storage: SftpStorage;
}

/** How full it is, how fast it answers, and whether Fleet could change something there. */
export function StorageDetails({ machineId, storage }: StorageDetailsProps) {
  const { lastLogin, readOnly, capacitySource, isSpaceRead, access, fingerprint } = storage;
  if (!lastLogin) return null;
  return (
    <section aria-label="Status">
      <Descriptions
        column={{ xs: 1, md: 2 }}
        size="small"
        items={[
          { key: 'space', label: 'Space', children: <SpaceText storage={storage} /> },
          {
            key: 'answer',
            label: 'Response time',
            children: `${lastLogin.connectMilliseconds} ms for the login, ${lastLogin.listMilliseconds} ms to list the folder`,
          },
          {
            key: 'login',
            label: 'Login',
            children: `${access.username} at ${access.host}, port ${access.port}`,
          },
          {
            key: 'rights',
            label: 'Permissions',
            children:
              readOnly === true
                ? 'Fleet has read-only access'
                : readOnly === false
                  ? 'This login can delete files. Fleet never does, but a read-only login is safer'
                  : 'Fleet cannot tell whether this login can delete files. Fleet never does, but a read-only login is safer',
          },
          { key: 'fingerprint', label: 'Fingerprint', children: <code className="break-all">{fingerprint}</code> },
        ]}
      />
      {isSpaceRead && capacitySource !== 'detected' && (
        <SizeForm machineId={machineId} capacityGb={storage.capacityGb} />
      )}
    </section>
  );
}

function SpaceText({ storage: { space, capacityGb, isSpaceRead } }: Pick<StorageDetailsProps, 'storage'>) {
  if (!space) return isSpaceRead && capacityGb === null ? 'Not reported by the server' : 'Fleet has not read it yet';
  const { usedBytes, sizeBytes, percent, isComplete, readAt } = space;
  return (
    <div className="w-full max-w-sm">
      {isComplete ? '' : 'At least '}
      {formatBytes(usedBytes)} used{sizeBytes !== null && ` of ${formatBytes(sizeBytes)}`}
      {percent !== null && <Progress percent={percent} size="small" aria-label="Space used" />}
      <div className="text-text-secondary">Read {readAt}</div>
    </div>
  );
}

function SizeForm({ machineId, capacityGb }: { machineId: string; capacityGb: number | null }) {
  const change = useChange();
  return (
    <Form
      name="sftp-size"
      layout="vertical"
      className="mt-3"
      initialValues={{ capacityGb }}
      onFinish={(entered: { capacityGb: number }) =>
        void change(
          () => saveSizeOfSftp({ data: { machineId, capacityGb: entered.capacityGb } }),
          'Saved. Fleet is adding up the file sizes',
        )
      }
    >
      <Form.Item
        label="Size of the storage in GB"
        extra="The server does not report it. If you enter the size you pay for, Fleet adds up all files once a day and tells you when the storage gets full."
      >
        <div className="flex flex-wrap gap-2">
          <Form.Item name="capacityGb" noStyle rules={[schemaRule(sftpCapacitySchema, 'Enter a whole number of GB')]}>
            <InputNumber className="w-32" controls={false} aria-label="Size of the storage in GB" />
          </Form.Item>
          <Button htmlType="submit">Save the size</Button>
        </div>
      </Form.Item>
    </Form>
  );
}
