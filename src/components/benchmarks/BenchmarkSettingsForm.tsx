import { useSuspenseQuery } from '@tanstack/react-query';
import { Button, Card, Form, Input, Space, type FormRule } from 'antd';
import { useState } from 'react';
import type { ZodType } from 'zod';
import { benchmarkSettingsQuery, saveSettingsOfBenchmarks } from '../../functions/benchmarks';
import {
  benchmarkSettingsSchema,
  firstBenchmarkSettings,
  mostPlaces,
  limitGigabytesSchema,
  type BenchmarkSettings,
} from '../../shared';
import { numberRule, toNumber } from '../common/numberFields';
import { useChange } from '../common/useChange';

interface Typed {
  limitGigabytes: string;
  places: Record<'name' | 'host' | 'firstPort' | 'lastPort', string>[];
}

const placeFields = benchmarkSettingsSchema.shape.places.element.shape;
const emptyPlace = { name: '', host: '', firstPort: '5201', lastPort: '5201' };

const toTyped = ({ limitGigabytes, places }: BenchmarkSettings): Typed => ({
  limitGigabytes: String(limitGigabytes),
  places: places.map((place) => ({ ...place, firstPort: String(place.firstPort), lastPort: String(place.lastPort) })),
});
const toSettings = ({ limitGigabytes, places }: Typed) => ({
  limitGigabytes: toNumber(limitGigabytes),
  places: places.map((place) => ({
    ...place,
    firstPort: toNumber(place.firstPort),
    lastPort: toNumber(place.lastPort),
  })),
});

const textRule = (schema: ZodType): FormRule => ({
  validator: (_, text: string) => {
    const { error } = schema.safeParse(text);
    return error ? Promise.reject(new Error(error.issues[0]?.message)) : Promise.resolve();
  },
});

/** For all machines. Whether a machine has a network test is decided on its own page. */
export function BenchmarkSettingsForm() {
  const { data: settings } = useSuspenseQuery(benchmarkSettingsQuery());
  const [form] = Form.useForm<Typed>();
  const [isSaving, setIsSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const change = useChange();
  const save = async (typed: Typed) => {
    const { data, error } = benchmarkSettingsSchema.safeParse(toSettings(typed));
    setProblem(error?.issues[0]?.message ?? null);
    if (!data) return;
    setIsSaving(true);
    await change(() => saveSettingsOfBenchmarks({ data }), 'Saved');
    setIsSaving(false);
  };
  return (
    <Card className="max-w-3xl">
      <Form
        form={form}
        name="benchmarks"
        layout="vertical"
        initialValues={toTyped(settings)}
        onFinish={(typed) => void save(typed)}
      >
        <Form.Item
          name="limitGigabytes"
          label="Most traffic of one run"
          extra="In and out together. A machine with a smaller allowance uses at most 1% of it."
          rules={[numberRule(limitGigabytesSchema)]}
        >
          <Input inputMode="numeric" autoComplete="off" suffix="GB" className="max-w-40" />
        </Form.Item>
        <Form.List name="places">
          {(places, { add, remove }) => (
            <>
              {places.map(({ key, name }) => (
                <fieldset key={key} className="mb-4 rounded-lg border border-border p-3">
                  <legend className="px-1">Location {name + 1}</legend>
                  <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-2">
                    <Form.Item name={[name, 'name']} label="Name" rules={[textRule(placeFields.name)]}>
                      <Input autoComplete="off" />
                    </Form.Item>
                    <Form.Item name={[name, 'host']} label="Server of iperf3" rules={[textRule(placeFields.host)]}>
                      <Input autoComplete="off" />
                    </Form.Item>
                    <Form.Item
                      name={[name, 'firstPort']}
                      label="First port"
                      rules={[numberRule(placeFields.firstPort)]}
                    >
                      <Input inputMode="numeric" autoComplete="off" />
                    </Form.Item>
                    <Form.Item name={[name, 'lastPort']} label="Last port" rules={[numberRule(placeFields.lastPort)]}>
                      <Input inputMode="numeric" autoComplete="off" />
                    </Form.Item>
                  </div>
                  <Button onClick={() => remove(name)} disabled={places.length === 1}>
                    Remove location {name + 1}
                  </Button>
                </fieldset>
              ))}
              <Button className="mb-4" onClick={() => add(emptyPlace)} disabled={places.length >= mostPlaces}>
                Add a location
              </Button>
            </>
          )}
        </Form.List>
        {problem && (
          <p role="alert" className="text-error">
            {problem}
          </p>
        )}
        <Space wrap>
          <Button type="primary" htmlType="submit" loading={isSaving}>
            Save
          </Button>
          <Button onClick={() => form.setFieldsValue(toTyped(firstBenchmarkSettings))}>Fill in the first values</Button>
        </Space>
      </Form>
    </Card>
  );
}
