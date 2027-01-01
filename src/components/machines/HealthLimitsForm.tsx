import { useSuspenseQuery } from '@tanstack/react-query';
import { Button, Card, Form, Input, Space } from 'antd';
import { useState } from 'react';
import { healthLimitsQuery, saveLimits } from '../../functions/monitoring';
import { firstHealthLimits, healthLimitsSchema, type HealthLimits } from '../../shared';
import { numberRule, toNumber, toTexts } from '../common/numberFields';
import { useChange } from '../common/useChange';

const fields: { name: keyof HealthLimits; label: string; unit: string }[] = [
  { name: 'diskPercent', label: 'Disk used', unit: '%' },
  { name: 'memoryPercent', label: 'RAM used', unit: '%' },
  { name: 'trafficPercent', label: 'Traffic of the monthly allowance', unit: '%' },
  { name: 'keyExpiryDays', label: 'Before a Tailscale key expires', unit: 'days' },
];

type Typed = Record<keyof HealthLimits, string>;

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
        initialValues={toTexts(limits)}
        onFinish={(typed) => void save(typed)}
      >
        {fields.map(({ name, label, unit }) => (
          <Form.Item key={name} name={name} label={label} rules={[numberRule(healthLimitsSchema.shape[name])]}>
            <Input inputMode="numeric" autoComplete="off" suffix={unit} className="max-w-40" />
          </Form.Item>
        ))}
        <Space wrap>
          <Button type="primary" htmlType="submit" loading={isSaving}>
            Save
          </Button>
          <Button onClick={() => form.setFieldsValue(toTexts(firstHealthLimits))}>Fill in the first values</Button>
        </Space>
      </Form>
    </Card>
  );
}
