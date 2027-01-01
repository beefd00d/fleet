import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Checkbox, Form, Input, InputNumber, Modal, Select, Spin, Switch } from 'antd';
import { useState } from 'react';
import { monitorChoicesQuery, monitorTryQuery, saveMonitorSettings, tryMonitorSettings } from '../../functions/uptime';
import {
  addressFamilyLabels,
  isExpectedStatus,
  longestTimeoutSeconds,
  monitorCheckSchema,
  mostExtraPlaces,
  saveMonitorSchema,
  usualStatus,
  type MonitorAddressFamily,
  type MonitorChoices,
  type MonitorExpectation,
  type MonitorSettings,
  type MonitorSuggestion,
  type MonitorType,
  type PlaceChoice,
  type PlaceResult,
  type ReachKind,
} from '../../shared';
import { useChange } from '../common/useChange';
import { placeLooks } from './uptimeText';

const types: { value: MonitorType; label: string }[] = [
  { value: 'http', label: 'Website' },
  { value: 'tcp', label: 'Port' },
  { value: 'ping', label: 'Ping' },
];
const reaches: { value: ReachKind; label: string }[] = [
  { value: 'internet', label: 'On the internet' },
  { value: 'tailnet', label: 'In your tailnet' },
];
const families: { value: MonitorAddressFamily; label: string }[] = [
  { value: 'both', label: 'IPv4 and IPv6, each for itself' },
  { value: 'ipv4', label: 'Only IPv4' },
  { value: 'ipv6', label: 'Only IPv6' },
];
const expectations: { value: MonitorExpectation; label: string }[] = [
  { value: 'up', label: 'Open' },
  { value: 'closed', label: 'Closed' },
];
const targetFields: Readonly<Record<MonitorType, { label: string; example: string }>> = {
  http: { label: 'Address', example: 'https://shop.example.dev/' },
  tcp: { label: 'Name or IP address', example: 'shop.example.dev' },
  ping: { label: 'Name or IP address', example: 'shop.example.dev' },
};

type FormValues = Omit<MonitorSettings, 'monitorId'>;
const newMonitor: FormValues = {
  name: '',
  machineId: null,
  type: 'http',
  target: '',
  port: null,
  addressFamily: 'both',
  expect: 'up',
  expectedStatus: [...usualStatus],
  followRedirects: true,
  verifyTls: true,
  reach: 'internet',
  intervalSeconds: 60,
  timeoutSeconds: 10,
  failuresBeforeAlert: 2,
  placeIds: [],
};
/** What another type cannot have, so that a field that is hidden never decides. */
const settle = (values: FormValues): FormValues => ({
  ...values,
  machineId: values.machineId ?? null,
  port: values.type === 'tcp' ? (values.port ?? null) : null,
  expect: values.type === 'tcp' ? values.expect : 'up',
});

interface MonitorFormProps {
  /** Null for a new one. */
  edited: MonitorSettings | null;
  /** The machine whose page this is. */
  machineId: string | null;
  onClose: () => void;
}

export function MonitorForm({ edited, machineId, onClose }: MonitorFormProps) {
  const { data: choices } = useQuery(monitorChoicesQuery());
  return (
    <Modal open footer={null} title={edited ? 'Edit the monitor' : 'Add a monitor'} onCancel={onClose} destroyOnHidden>
      {choices ? <MonitorFields edited={edited} machineId={machineId} choices={choices} onClose={onClose} /> : <Spin />}
    </Modal>
  );
}

function MonitorFields({ edited, machineId, choices, onClose }: MonitorFormProps & { choices: MonitorChoices }) {
  const [form] = Form.useForm<FormValues>();
  const [busyWith, setBusyWith] = useState<'save' | 'try' | null>(null);
  const [tryId, setTryId] = useState<string | null>(null);
  const change = useChange();
  const type = (Form.useWatch('type', form) as MonitorType | undefined) ?? edited?.type ?? newMonitor.type;
  const placeIds = (Form.useWatch('placeIds', form) as string[] | undefined) ?? [];
  const suggested = choices.places.filter(({ isSuggested }) => isSuggested).map(({ id }) => id);
  const showErrors = (issues: { path: PropertyKey[]; message: string }[]) =>
    form.setFields(
      issues.map(({ path, message }) => ({ name: String(path[0] ?? 'target') as keyof FormValues, errors: [message] })),
    );
  const readValues = () => settle({ ...newMonitor, ...form.getFieldsValue(true) });
  const save = async () => {
    const parsed = saveMonitorSchema.safeParse({ ...readValues(), monitorId: edited?.monitorId ?? null });
    if (!parsed.success) {
      showErrors(parsed.error.issues);
      return;
    }
    setBusyWith('save');
    const saved = await change(() => saveMonitorSettings({ data: parsed.data }), 'The monitor is saved');
    setBusyWith(null);
    if (saved) onClose();
  };
  const tryIt = async () => {
    const {
      name: _name,
      machineId: _machineId,
      intervalSeconds: _interval,
      failuresBeforeAlert: _failures,
      ...check
    } = readValues();
    const parsed = monitorCheckSchema.safeParse(check);
    if (!parsed.success) {
      showErrors(parsed.error.issues);
      return;
    }
    setBusyWith('try');
    const started = await change(() => tryMonitorSettings({ data: parsed.data }));
    setBusyWith(null);
    setTryId(started?.jobId ?? null);
  };
  const choose = (suggestion: MonitorSuggestion) => {
    const { name, type: chosenType, target, port, reach, machineId: owner } = suggestion;
    form.setFieldsValue({ name, type: chosenType, target, port, reach, machineId: owner });
    setTryId(null);
  };
  const suggestions = choices.suggestions.filter((one) => machineId === null || one.machineId === machineId);
  return (
    <Form
      form={form}
      name="monitor"
      layout="vertical"
      initialValues={edited ?? { ...newMonitor, machineId, placeIds: suggested }}
      // What a try found is about the settings of before.
      onValuesChange={(changed: Partial<FormValues>) => 'expectedStatus' in changed || setTryId(null)}
      onFinish={() => void save()}
    >
      {!edited && suggestions.length > 0 && (
        <Form.Item label="Suggestions" htmlFor="monitor_suggestion">
          <Select
            id="monitor_suggestion"
            aria-label="Suggestions"
            placeholder="Names and open ports of your machines"
            options={suggestions.map(({ name, machineName, reach }, index) => ({
              value: index,
              label: `${name}, on ${machineName}${reach === 'tailnet' ? ', in your tailnet' : ''}`,
            }))}
            onChange={(index: number) => suggestions[index] && choose(suggestions[index])}
          />
        </Form.Item>
      )}
      <Form.Item name="type" label="What to check">
        <Select options={types} />
      </Form.Item>
      <Form.Item name="target" label={targetFields[type].label}>
        <Input placeholder={targetFields[type].example} autoComplete="off" />
      </Form.Item>
      {type === 'tcp' && (
        <>
          <Form.Item name="port" label="Port">
            <InputNumber min={1} max={65_535} precision={0} />
          </Form.Item>
          <Form.Item name="expect" label="It should be">
            <Select options={expectations} />
          </Form.Item>
        </>
      )}
      <Form.Item name="reach" label="Where visitors reach it">
        <Select options={reaches} />
      </Form.Item>
      <Form.Item name="name" label="Name of the monitor">
        <Input autoComplete="off" />
      </Form.Item>
      <Form.Item
        name="placeIds"
        label="Check from"
        extra={`${choices.centralName ?? 'The machine that Fleet runs on'} always checks. Two or three places far apart are enough.`}
      >
        <PlacePicker places={choices.places} machines={choices.machines} />
      </Form.Item>
      {choices.places.some(({ id, isHome }) => isHome && placeIds.includes(id)) && (
        <Alert
          className="mb-4"
          type="warning"
          showIcon
          title="What you check sees the IP address of your home, every time"
        />
      )}
      <details className="mb-4">
        <summary className="cursor-pointer">More settings</summary>
        <div className="pt-3">
          {type === 'http' && (
            <>
              <Form.Item
                name="expectedStatus"
                label="Expected status codes"
                extra="Codes such as 200, or ranges such as 200-299"
              >
                <Select mode="tags" tokenSeparators={[',', ' ']} open={false} suffixIcon={null} />
              </Form.Item>
              <Form.Item name="followRedirects" label="Follow redirects" valuePropName="checked">
                <Switch />
              </Form.Item>
              <Form.Item
                name="verifyTls"
                label="Check the certificate"
                valuePropName="checked"
                extra="Off only for a website that made its own certificate"
              >
                <Switch />
              </Form.Item>
            </>
          )}
          <Form.Item name="addressFamily" label="IP version">
            <Select options={families} />
          </Form.Item>
          <Form.Item name="machineId" label="It runs on">
            <Select
              allowClear
              placeholder="No machine of yours"
              options={choices.machines.map(({ id, name }) => ({ value: id, label: name }))}
            />
          </Form.Item>
          <Form.Item name="intervalSeconds" label="Seconds between two checks" extra="30 at least">
            <InputNumber min={30} max={86_400} precision={0} />
          </Form.Item>
          <Form.Item name="timeoutSeconds" label="Seconds to wait for an answer">
            <InputNumber min={1} max={longestTimeoutSeconds} precision={0} />
          </Form.Item>
          <Form.Item
            name="failuresBeforeAlert"
            label="Failures in a row before an alert"
            extra="After the first one Fleet looks again every 30 seconds"
          >
            <InputNumber min={1} max={10} precision={0} />
          </Form.Item>
        </div>
      </details>
      {tryId !== null && (
        <TryResult
          jobId={tryId}
          expected={type === 'http' ? readValues().expectedStatus : null}
          onExpect={(code) => form.setFieldsValue({ expectedStatus: [String(code)] })}
        />
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button loading={busyWith === 'try'} disabled={busyWith === 'save'} onClick={() => void tryIt()}>
          Try it
        </Button>
        <Button type="primary" htmlType="submit" loading={busyWith === 'save'} disabled={busyWith === 'try'}>
          Save
        </Button>
      </div>
    </Form>
  );
}

interface PlacePickerProps {
  places: PlaceChoice[];
  /** For the name of one that was chosen and cannot check any more. */
  machines: MonitorChoices['machines'];
  /** From `Form.Item`. */
  value?: string[];
  onChange?: (placeIds: string[]) => void;
}

function PlacePicker({ places, machines, value = [], onChange }: PlacePickerProps) {
  // From the first value, so that one stays visible after it was unticked.
  const [chosen] = useState(value);
  const gone = chosen.filter((id) => places.every((place) => place.id !== id));
  if (places.length + gone.length === 0) return <div>Fleet has no login on any other machine yet.</div>;
  return (
    <Checkbox.Group
      className="flex flex-col gap-1"
      value={value}
      onChange={onChange}
      options={[
        ...places.map(({ id, name, city, isHome }) => ({
          value: id,
          label: `${name}${city ? `, ${city}` : ''}${isHome ? ' (at home)' : ''}`,
          disabled: value.length >= mostExtraPlaces && !value.includes(id),
        })),
        ...gone.map((id) => ({
          value: id,
          label: `${machines.find((machine) => machine.id === id)?.name ?? 'A machine that is not in use'} (Fleet cannot check from it any more)`,
          disabled: !value.includes(id),
        })),
      ]}
    />
  );
}

interface TryResultProps {
  jobId: string;
  /** Null when the check has no status codes. */
  expected: readonly string[] | null;
  onExpect: (code: number) => void;
}

/** What each place found just now, and the code that a website answered with, to take over as the expected one. */
function TryResult({ jobId, expected, onExpect }: TryResultProps) {
  const { data } = useQuery(monitorTryQuery(jobId));
  if (!data?.isFinished) {
    return (
      <div className="mb-4" role="status">
        <Spin size="small" /> Fleet checks it from each place. This can take half a minute.
      </div>
    );
  }
  if (data.problem) return <Alert className="mb-4" type="error" showIcon title={data.problem} />;
  const codes = [...new Set(data.results.flatMap(({ statusCode }) => statusCode ?? []))];
  const offered = expected && codes.length === 1 && !isExpectedStatus(codes[0] ?? 0, expected) ? codes[0] : undefined;
  return (
    <div className="mb-4 flex flex-col gap-2" role="status">
      <strong>Found just now</strong>
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {data.results.map((result) => (
          <li key={`${result.machineId} ${result.family}`} className="break-words">
            {describeResult(result)}
          </li>
        ))}
      </ul>
      {offered !== undefined && (
        <div>
          <Button size="small" onClick={() => onExpect(offered)}>
            Expect {offered} from now on
          </Button>
        </div>
      )}
    </div>
  );
}

function describeResult({ placeName, family, ok, excludedBy, statusCode, responseMs, error }: PlaceResult): string {
  const state = excludedBy ? 'excluded' : ok === null ? 'unknown' : ok ? 'ok' : 'failed';
  const details = [
    error,
    ok && statusCode !== null && `answers with ${statusCode}`,
    ok && responseMs !== null && `in ${responseMs} ms`,
  ].filter(Boolean);
  return `${placeName}, ${addressFamilyLabels[family]}: ${placeLooks[state].label}${details.length > 0 ? `. ${details.join(', ')}` : ''}`;
}
