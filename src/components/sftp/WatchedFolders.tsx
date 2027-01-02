import { AutoComplete, Button, Form, Input, Popconfirm, Select, Tag } from 'antd';
import { unwatchFolderOfSftp, watchFolderOfSftp } from '../../functions/sftp';
import type { SftpStorage } from '../../server/sftp/describeSftp';
import {
  describeExpectation,
  describeFolder,
  expectationChoices,
  watchFolderSchema,
  type FolderToWatch,
} from '../../shared';
import { useChange } from '../common/useChange';
import { fieldRule } from '../integrations/savedKeys';

const secondsPerDay = 86_400;
const { shape } = watchFolderSchema;
type Folder = SftpStorage['folders'][number];

interface WatchedFoldersProps {
  machineId: string;
  storage: SftpStorage;
}

/** The folders in which new backups should arrive, and when the newest came. */
export function WatchedFolders({ machineId, storage }: WatchedFoldersProps) {
  const { folders, foundFolders, foldersReadAt, lastLogin, status } = storage;
  const change = useChange();
  const [form] = Form.useForm<Omit<FolderToWatch, 'machineId'>>();
  if (!lastLogin && folders.length === 0) return null;
  const watch = async (entered: Omit<FolderToWatch, 'machineId'>) => {
    const isSaved = await change(
      () => watchFolderOfSftp({ data: { machineId, ...entered } }),
      'Saved. Fleet is checking the folder',
    );
    if (isSaved) form.resetFields();
  };
  const known = new Set(folders.map(({ path }) => path));
  return (
    <section aria-label="Watched folders">
      <h3 className="mt-0 mb-2 text-base font-semibold">Watched folders</h3>
      <p className="mt-0 mb-3">
        Fleet tells you when no new file has arrived for one and a half times the expected interval. A new file only
        shows that something was saved. Only a test restore shows whether a backup can be restored.
      </p>
      {folders.length === 0 && <p className="mt-0 mb-4 text-text-secondary">No watched folders yet.</p>}
      <ul className="m-0 mb-4 list-none p-0">
        {folders.map((folder) => (
          <li
            key={folder.path}
            className="flex flex-wrap items-start justify-between gap-2 border-b border-border py-2"
          >
            <div className="min-w-0 flex-1 wrap-anywhere">
              {describeFolder(folder)}{' '}
              <FolderState folder={folder} isCurrent={foldersReadAt !== null && status === 'working'} />
              <div className="text-text-secondary">
                {describeExpectation(folder.expectedEverySeconds)}
                {folder.lastChangeAt && `. Newest file ${folder.lastChangeAt}`}
              </div>
            </div>
            <Popconfirm
              title="Stop watching this folder?"
              description="Nothing changes on the storage."
              okText="Stop"
              onConfirm={() =>
                void change(
                  () => unwatchFolderOfSftp({ data: { machineId, path: folder.path } }),
                  'Fleet no longer watches it',
                )
              }
            >
              <Button size="small">Stop watching</Button>
            </Popconfirm>
          </li>
        ))}
      </ul>
      {foldersReadAt && folders.length > 0 && (
        <p className="mt-0 mb-4 text-text-secondary">Last checked {foldersReadAt}</p>
      )}
      <Form
        form={form}
        name="sftp-folder"
        layout="vertical"
        initialValues={{ label: '', expectedEverySeconds: secondsPerDay }}
        onFinish={(entered) => void watch(entered)}
      >
        <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-3">
          <Form.Item
            name="path"
            label="Folder"
            extra="Relative to the login folder, or an absolute path that starts with a slash."
            validateTrigger="onBlur"
            rules={[fieldRule(shape.path)]}
          >
            <AutoComplete
              options={foundFolders.filter((name) => !known.has(name)).map((name) => ({ value: name }))}
              showSearch={{ filterOption: (typed, option) => option?.value.includes(typed) ?? false }}
            />
          </Form.Item>
          <Form.Item name="label" label="What is in it?" validateTrigger="onBlur" rules={[fieldRule(shape.label)]}>
            <Input placeholder="For example: shop database" />
          </Form.Item>
          <Form.Item name="expectedEverySeconds" label="New files expected">
            <Select options={expectationChoices.map(({ label, seconds }) => ({ label, value: seconds }))} />
          </Form.Item>
        </div>
        <Button htmlType="submit">Watch this folder</Button>
      </Form>
    </section>
  );
}

function FolderState({ folder, isCurrent }: { folder: Folder; isCurrent: boolean }) {
  if (!isCurrent) return <Tag>Currently unknown</Tag>;
  if (folder.problem) return <Tag color="warning">This folder {folder.problem}</Tag>;
  return folder.isLate ? <Tag color="warning">No new files</Tag> : <Tag color="success">New files arrive</Tag>;
}
