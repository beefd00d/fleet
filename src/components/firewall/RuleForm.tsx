import { Form, Input, Modal, Select } from 'antd';
import { useState } from 'react';
import { previewFirewallChange } from '../../functions/firewall';
import { ownerRuleSchema, writeUfwCommand, type FixStart, type OwnerRule } from '../../shared';
import { useChange } from '../common/useChange';

const actions: { value: OwnerRule['action']; label: string }[] = [
  { value: 'allow', label: 'Let in' },
  { value: 'deny', label: 'Drop' },
];
const protocols: { value: OwnerRule['protocol']; label: string }[] = [
  { value: 'tcp', label: 'TCP' },
  { value: 'udp', label: 'UDP' },
  { value: 'any', label: 'TCP and UDP' },
];
const newRule: OwnerRule = { action: 'allow', protocol: 'tcp', port: null, source: null };

interface FormValues {
  action: OwnerRule['action'];
  protocol: OwnerRule['protocol'];
  port?: string;
  source?: string;
}

const readRule = ({ action, protocol, port, source }: FormValues) =>
  ownerRuleSchema.safeParse({ action, protocol, port: port?.trim() || null, source: source?.trim() || null });

interface RuleFormProps {
  machineId: string;
  /** The rule that is edited, with its mark. Null for a new one. */
  edited: { mark: string; rule: OwnerRule } | null;
  /** On the central machine the owner runs the command. */
  isByHand: boolean;
  onStart: (start: FixStart) => void;
  onClose: () => void;
}

/** Asks for a rule. What it changes is shown in the next dialog, before anything happens. */
export function RuleForm({ machineId, edited, isByHand, onStart, onClose }: RuleFormProps) {
  const [form] = Form.useForm<FormValues>();
  const [isAsking, setIsAsking] = useState(false);
  const change = useChange();
  const { action, protocol, port, source } = edited?.rule ?? newRule;
  const ask = async (values: FormValues) => {
    const parsed = readRule(values);
    if (!parsed.success) {
      form.setFields(
        parsed.error.issues.map(({ path, message }) => ({
          name: String(path[0] ?? 'port') as keyof FormValues,
          errors: [message],
        })),
      );
      return;
    }
    if (isByHand) {
      onStart({
        kind: 'by_hand',
        reason:
          'Fleet runs on this machine and never changes it. Run this on the machine itself, and keep a second connection open until a new login works',
        commands: [writeUfwCommand(parsed.data)],
      });
      return;
    }
    setIsAsking(true);
    const result = await change(() =>
      previewFirewallChange({ data: { machineId, add: parsed.data, remove: edited?.mark ?? null } }),
    );
    setIsAsking(false);
    if (result) onStart({ kind: 'preview', jobId: result.jobId });
  };
  return (
    <Modal
      open
      title={edited ? 'Edit the rule' : 'Add a rule'}
      okText={isByHand ? 'Show the command' : 'Show what changes'}
      confirmLoading={isAsking}
      onOk={() => form.submit()}
      onCancel={onClose}
      destroyOnHidden
    >
      <p>
        A rule does not open the port of a container, because Docker sends its connections past these rules. What no
        rule lets in is dropped already.
      </p>
      <Form
        form={form}
        layout="vertical"
        initialValues={{ action, protocol, port: port ?? '', source: source ?? '' }}
        onFinish={(values) => void ask(values)}
      >
        <Form.Item name="action" label="What to do">
          <Select options={actions} />
        </Form.Item>
        <Form.Item name="protocol" label="Protocol">
          <Select options={protocols} />
        </Form.Item>
        <Form.Item name="port" label="Port" extra="Such as 8080, or 8000:8010 for a range. Empty for every port">
          <Input inputMode="numeric" autoComplete="off" />
        </Form.Item>
        <Form.Item name="source" label="From" extra="An address or a network. Empty for everybody">
          <Input autoComplete="off" />
        </Form.Item>
      </Form>
    </Modal>
  );
}
