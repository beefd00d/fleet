import { Button, Card, Form, Space } from 'antd';
import { useState, type ReactNode } from 'react';
import type { ZodType } from 'zod';
import { useSettingForm, type SettingFormOptions } from './useSettingForm';

interface SettingCardProps<Value, Typed> extends SettingFormOptions<Value, Typed> {
  title?: string;
  /** Of the form, which makes the IDs of its fields. */
  name: string;
  toValue: (typed: Typed) => unknown;
  /** The one of the server. What it says about several fields together is shown above the button. */
  schema: ZodType<Value>;
  /** What a new Fleet has. */
  first?: Value;
  /** The fields, and what the owner reads before them. */
  children: ReactNode;
}

/** A saved setting on a page of Settings. */
export function SettingCard<Value, Typed extends object>({
  title,
  name,
  toValue,
  schema,
  first,
  children,
  ...options
}: SettingCardProps<Value, Typed>) {
  const { form, isChanged, isSaving, submit } = useSettingForm(options);
  const [problem, setProblem] = useState<string | null>(null);
  const save = async (typed: Typed) => {
    const { success, data, error } = schema.safeParse(toValue(typed));
    setProblem(error?.issues[0]?.message ?? null);
    if (success) await submit(typed, data);
  };
  return (
    <Card title={title} className="max-w-settings">
      <Form
        form={form}
        name={name}
        layout="vertical"
        initialValues={options.toTyped(options.saved)}
        onFinish={(typed) => void save(typed)}
      >
        {children}
        {problem && (
          <p role="alert" className="text-error">
            {problem}
          </p>
        )}
        <Space wrap>
          <Button type="primary" htmlType="submit" loading={isSaving} disabled={!isChanged}>
            Save
          </Button>
          {first !== undefined && (
            <Button onClick={() => form.setFieldsValue(options.toTyped(first))}>Fill in the first values</Button>
          )}
        </Space>
      </Form>
    </Card>
  );
}
