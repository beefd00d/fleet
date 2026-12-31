import { useSuspenseQuery } from '@tanstack/react-query';
import { Button, Card, Form, Input, Space } from 'antd';
import { useState } from 'react';
import { healthLimitsQuery, saveLimits } from '../../functions/monitoring';
import { firstHealthLimits, healthLimitsSchema, type HealthLimits } from '../../shared';
import { useChange } from '../common/useChange';

const fields: { name: keyof HealthLimits; label: string; unit: string }[] = [
  { name: 'diskPercent', label: 'Disk used', unit: '%' },
  { name: 'memoryPercent', label: 'RAM used', unit: '%' },
  { name: 'trafficPercent', label: 'Traffic of the monthly allowance', unit: '%' },
  { name: 'keyExpiryDays', label: 'Before a Tailscale key expires', unit: 'days' },
];

type Typed = Record<keyof HealthLimits, string>;
const toText = (limits: HealthLimits) =>
  Object.fromEntries(Object.entries(limits).map(([name, value]) => [name, String(value)])) as Typed;
/** An empty field is no zero. */
const toNumber = (text: string) => (text.trim() === '' ? NaN : Number(text));

export function HealthLimitsForm() {
  const { data: limits } = useSuspenseQuery(healthLimitsQuery());
  const [form] = Form.useForm<Typed>();
  const [isSaving, setIsSaving] = useState(false);
  const change = useChange();
  const save = async (typed: Typed) => {
    const data = healthLimitsSchema.parse(
      Object.fromEntries(Object.entries(typed).map(([name, text]) => [name, toNumber(text)])),
    );
    setIsSaving(true);
    await change(() => saveLimits({ data }), 'Saved');
    setIsSaving(false);
  };
  return (
    <Card className="max-w-3xl">
      <Form
        form={form}
        name="health-limits"
        layout="vertical"
        initialValues={toText(limits)}
        onFinish={(typed) => void save(typed)}
      >
        {fields.map(({ name, label, unit }) => (
          <Form.Item
            key={name}
            name={name}
            label={label}
            rules={[
              {
                validator: (_, text: string) => {
                  const { error } = healthLimitsSchema.shape[name].safeParse(toNumber(text));
                  return error ? Promise.reject(new Error(error.issues[0]?.message)) : Promise.resolve();
                },
              },
            ]}
          >
            <Input inputMode="numeric" autoComplete="off" suffix={unit} className="max-w-40" />
          </Form.Item>
        ))}
        <Space wrap>
          <Button type="primary" htmlType="submit" loading={isSaving}>
            Save
          </Button>
          <Button onClick={() => form.setFieldsValue(toText(firstHealthLimits))}>Fill in the first values</Button>
        </Space>
      </Form>
    </Card>
  );
}
