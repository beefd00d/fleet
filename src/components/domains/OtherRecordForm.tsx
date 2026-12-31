import { Alert, Button, Form, Input, InputNumber, Modal, Select } from 'antd';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { saveOtherRecord } from '../../functions/domains';
import {
  isOtherRecordType,
  isRecordContent,
  isUsableRecordName,
  isUsedForEmail,
  otherRecordHints,
  otherRecordTypes,
  shortestTtlSeconds,
  typesWithPriority,
  type DomainRow,
  type OtherRecord,
  type OtherRecordType,
} from '../../shared';
import { useChange } from '../common/useChange';
import { DomainField } from './DomainField';
import { seenRecordOf, withoutDomain } from './recordText';
import { useConfirmEmail } from './useConfirmEmail';

interface Values {
  domainId?: string;
  type: OtherRecordType;
  name?: string;
  content: string;
  prio?: number;
  ttl: number;
}

interface OtherRecordFormProps {
  /** Those that the record can be made in. For a present record its own one. */
  domains: readonly Pick<DomainRow, 'id' | 'name'>[];
  /** Null for a new record. */
  record: OtherRecord | null;
}

const defaultPriority = 10;
const longestTtlSeconds = 86_400;
const highestPriority = 65_535;

export function OtherRecordForm({ domains, record }: OtherRecordFormProps) {
  const [form] = Form.useForm<Values>();
  const [isOpen, setIsOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const change = useChange();
  const navigate = useNavigate();
  const confirmEmail = useConfirmEmail();
  const onlyDomain = domains.length === 1 ? domains[0] : undefined;
  const domainId = Form.useWatch<string | undefined>('domainId', form) ?? onlyDomain?.id;
  const domainName = domains.find(({ id }) => id === domainId)?.name;
  const presentType = record && isOtherRecordType(record.type) ? record.type : 'CNAME';
  const type = Form.useWatch<Values['type'] | undefined>('type', form) ?? presentType;
  const { purpose, example } = otherRecordHints[type];

  const save = async ({ name: text, content: typed, prio, ttl }: Values) => {
    if (!domainId) return;
    const name = withoutDomain(text ?? '', domainName);
    const content = typed.trim();
    const isForEmail = isUsedForEmail({ type, name, content }) || (record?.isForEmail ?? false);
    if (isForEmail && !(await confirmEmail())) return;
    setIsSaving(true);
    const data = {
      domainId,
      seen: record && seenRecordOf(record),
      type,
      name,
      content,
      prio: typesWithPriority.includes(type) ? (prio ?? defaultPriority) : null,
      ttl,
      isEmailConfirmed: isForEmail,
    };
    const result = await change(() => saveOtherRecord({ data }), 'The job is in the queue');
    setIsSaving(false);
    if (result) await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
  };

  return (
    <>
      <Button size={record ? 'small' : 'middle'} onClick={() => setIsOpen(true)}>
        {record ? 'Edit' : 'Add a record'}
      </Button>
      <Modal
        title={record ? `Edit the ${record.type} record of ${record.name}` : 'Add a record'}
        open={isOpen}
        okText="Save"
        confirmLoading={isSaving}
        onOk={form.submit}
        onCancel={() => setIsOpen(false)}
        destroyOnHidden
      >
        <Form
          form={form}
          name={`record-${record?.id ?? 'new'}`}
          layout="vertical"
          preserve={false}
          initialValues={{
            domainId: onlyDomain?.id,
            type: presentType,
            name: record ? withoutDomain(record.name, domainName) : undefined,
            content: record?.content,
            prio: record?.prio ?? defaultPriority,
            ttl: record?.ttl ?? shortestTtlSeconds,
          }}
          onFinish={(values) => void save(values)}
        >
          {!record && <DomainField domains={domains} />}
          <Form.Item name="type" label="Type" hidden={record !== null}>
            <Select options={otherRecordTypes.map((value) => ({ value, label: value }))} />
          </Form.Item>
          <Alert className="mb-4" type="info" title={purpose} />
          <Form.Item
            name="name"
            label="Name"
            extra={`Leave it empty for ${domainName ?? 'the domain'} itself`}
            rules={[
              {
                validator: (_, text: string | undefined) =>
                  isUsableRecordName(withoutDomain(text ?? '', domainName))
                    ? Promise.resolve()
                    : Promise.reject(new Error('Use letters, digits, hyphens, underscores and dots')),
              },
            ]}
          >
            <Input suffix={domainName && `.${domainName}`} autoComplete="off" autoCapitalize="none" />
          </Form.Item>
          <Form.Item
            name="content"
            label="Value"
            extra={`Such as ${example}`}
            dependencies={['type']}
            rules={[
              {
                validator: (_, text: string | undefined) =>
                  isRecordContent(type, (text ?? '').trim())
                    ? Promise.resolve()
                    : Promise.reject(new Error(`This is no value for a record of type ${type}`)),
              },
            ]}
          >
            <Input.TextArea autoSize={{ minRows: 1, maxRows: 6 }} autoComplete="off" />
          </Form.Item>
          {typesWithPriority.includes(type) && (
            <Form.Item name="prio" label="Priority" rules={[{ required: true, message: 'Enter a number' }]}>
              <InputNumber min={0} max={highestPriority} precision={0} />
            </Form.Item>
          )}
          <Form.Item
            name="ttl"
            label="Time to live, in seconds"
            extra="How long others may keep the answer. A change takes up to this long to reach everyone."
            rules={[{ required: true, message: 'Enter a number' }]}
          >
            <InputNumber min={shortestTtlSeconds} max={longestTtlSeconds} precision={0} />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}
