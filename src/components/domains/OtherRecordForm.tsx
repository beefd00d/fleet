import { Alert, Button, Form, Input, InputNumber, Modal, Select } from 'antd';
import { useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { domainsQuery, saveOtherRecord } from '../../functions/domains';
import {
  isNameForType,
  isOtherRecordType,
  isRecordContent,
  isUsableRecordName,
  isUsedForEmail,
  otherRecordHints,
  otherRecordTypes,
  serviceNameHint,
  shortestTtlSeconds,
  typesWithPriority,
  type DomainRow,
  type OtherRecord,
  type OtherRecordType,
} from '../../shared';
import { useChange } from '../common/useChange';
import { DomainField, rejectOtherDomain } from './DomainField';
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
  /** The one of a present record, or a suggestion for a new one. */
  domain: Pick<DomainRow, 'id' | 'name'> | null;
  /** Null for a new record. */
  record: OtherRecord | null;
}

const defaultPriority = 10;
const longestTtlSeconds = 86_400;
const highestPriority = 65_535;

export function OtherRecordForm(props: OtherRecordFormProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [isClosed, setIsClosed] = useState(true);
  const open = () => {
    setIsClosed(false);
    setIsOpen(true);
  };
  return (
    <>
      <Button size={props.record ? 'small' : 'middle'} onClick={open}>
        {props.record ? 'Edit' : 'Add a record'}
      </Button>
      {/* Made anew each time, so that nothing of an earlier opening is left in it, such as another domain.
          It stays until it has closed, because it then gives the focus back to the button. */}
      {!isClosed && (
        <RecordDialog {...props} isOpen={isOpen} onClose={() => setIsOpen(false)} onClosed={() => setIsClosed(true)} />
      )}
    </>
  );
}

interface RecordDialogProps extends OtherRecordFormProps {
  isOpen: boolean;
  onClose: () => void;
  /** After it has disappeared. */
  onClosed: () => void;
}

function RecordDialog({ domain, record, isOpen, onClose, onClosed }: RecordDialogProps) {
  const { data: list } = useSuspenseQuery(domainsQuery());
  const domains = list.domains.filter(({ managed }) => managed);
  const [form] = Form.useForm<Values>();
  // The list is read again while the form keeps what it was filled from, and Fleet compares that with what is there now.
  const [filledFrom] = useState(record);
  const [isSaving, setIsSaving] = useState(false);
  const change = useChange();
  const navigate = useNavigate();
  const confirmEmail = useConfirmEmail();
  const suggestedId = (domain ?? (domains.length === 1 ? domains[0] : undefined))?.id;
  const domainId = Form.useWatch<string | undefined>('domainId', form) ?? suggestedId;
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
      seen: filledFrom && seenRecordOf(filledFrom),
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
    <Modal
      title={record ? `Edit the ${record.type} record of ${record.name}` : 'Add a record'}
      open={isOpen}
      okText="Save"
      confirmLoading={isSaving}
      onOk={form.submit}
      onCancel={onClose}
      afterClose={onClosed}
    >
      <Form
        form={form}
        name={`record-${record?.id ?? 'new'}`}
        layout="vertical"
        initialValues={{
          domainId: suggestedId,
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
          dependencies={['domainId', 'type']}
          label="Name"
          extra={type === 'SRV' ? serviceNameHint : `Leave it empty for ${domainName ?? 'the domain'} itself`}
          rules={[
            {
              validator: (_, text: string | undefined) =>
                isUsableRecordName(withoutDomain(text ?? '', domainName))
                  ? Promise.resolve()
                  : Promise.reject(new Error('Use letters, digits, hyphens, underscores and dots')),
            },
            rejectOtherDomain(domains, domainName),
            {
              validator: (_, text: string | undefined) =>
                isNameForType(type, withoutDomain(text ?? '', domainName))
                  ? Promise.resolve()
                  : Promise.reject(new Error(serviceNameHint)),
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
  );
}
