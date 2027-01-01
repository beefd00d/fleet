import { useSuspenseQuery } from '@tanstack/react-query';
import { Button, Form, Input, type FormRule } from 'antd';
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
import { SettingCard } from '../common/SettingCard';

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
  return (
    <SettingCard
      name="benchmarks"
      saved={settings}
      toTyped={toTyped}
      toValue={toSettings}
      schema={benchmarkSettingsSchema}
      first={firstBenchmarkSettings}
      save={(data) => saveSettingsOfBenchmarks({ data })}
    >
      <Form.Item
        name="limitGigabytes"
        label="Traffic limit per run"
        extra="Inbound and outbound together. A machine with a small allowance uses at most 1% of it."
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
                  <Form.Item name={[name, 'host']} label="iperf3 server" rules={[textRule(placeFields.host)]}>
                    <Input autoComplete="off" />
                  </Form.Item>
                  <Form.Item name={[name, 'firstPort']} label="First port" rules={[numberRule(placeFields.firstPort)]}>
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
    </SettingCard>
  );
}
