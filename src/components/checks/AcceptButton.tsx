import { Button, Form, Input, Modal } from 'antd';
import { useState } from 'react';
import { acceptCheck } from '../../functions/checks';
import { acceptCheckSchema, type ShownCheck } from '../../shared';
import { schemaRule } from '../common/schemaRule';
import { useChange } from '../common/useChange';

interface AcceptButtonProps {
  check: Pick<ShownCheck, 'machineId' | 'machineName' | 'key' | 'title'>;
  /** What is accepted, whole, so that the owner never agrees to something that is not shown. */
  lines: string[];
  marks: string[];
  label?: string;
}

/** **This is expected**: asks why, and takes exactly what is shown into the expected state. */
export function AcceptButton({ check, lines, marks, label = 'This is expected' }: AcceptButtonProps) {
  const [form] = Form.useForm<{ reason: string }>();
  // What was there when the button was pressed. The page can load a newer result behind the dialog.
  const [asked, setAsked] = useState<{ lines: string[]; marks: string[] } | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const change = useChange();
  const { machineId, machineName, key, title } = check;
  const save = async ({ reason }: { reason: string }) => {
    if (!asked) return;
    setIsSaving(true);
    await change(
      () => acceptCheck({ data: { machineId, checkKey: key, reason, seen: asked.marks } }),
      'Saved as expected',
    );
    setIsSaving(false);
    setAsked(null);
  };
  return (
    <>
      <Button size="small" onClick={() => setAsked({ lines, marks })}>
        {label}
      </Button>
      <Modal
        open={asked !== null}
        title={`Is this expected on ${machineName}?`}
        okText="This is expected"
        onOk={() => form.submit()}
        onCancel={() => setAsked(null)}
        confirmLoading={isSaving}
        destroyOnHidden
      >
        <p>{title}. Fleet will stop reporting this:</p>
        <ul className="max-h-72 overflow-y-auto pl-5">
          {(asked?.lines ?? []).map((line, index) => (
            // Two of them can read the same.
            <li key={`${index} ${line}`} className="wrap-anywhere">
              {line}
            </li>
          ))}
        </ul>
        <Form form={form} layout="vertical" preserve={false} onFinish={(values) => void save(values)}>
          <Form.Item
            name="reason"
            label="Why is it expected?"
            rules={[
              schemaRule(acceptCheckSchema.shape.reason, 'Enter why this is expected', 'Use up to 500 characters'),
            ]}
          >
            <Input autoFocus placeholder="I added this user for the backup" />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}
