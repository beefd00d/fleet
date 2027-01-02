import { deepEqual } from '@tanstack/react-router';
import { Alert, Button, Form, Input, Modal, type FormRule } from 'antd';
import { useState } from 'react';
import type { ZodType } from 'zod';
import { benchmarkPlaceSchema, mostPlaces, type BenchmarkPlace } from '../../shared';
import { numberRule, toNumber } from '../common/numberFields';
import { useHeldPage } from '../connection/heldPage';

interface BenchmarkPlacesProps {
  // From `Form.Item`.
  value?: BenchmarkPlace[];
  onChange?: (places: BenchmarkPlace[]) => void;
}

/** A field of the form around it, so nothing here is saved before its button. */
export function BenchmarkPlaces({ value: places = [], onChange }: BenchmarkPlacesProps) {
  /** `place` is null for a new one. `seen` is the list when the window opened, because the form follows what is saved elsewhere. */
  const [edited, setEdited] = useState<{ place: BenchmarkPlace | null; seen: BenchmarkPlace[] } | null>(null);
  const edit = (place: BenchmarkPlace | null) => setEdited({ place, seen: places });
  const editedHost = edited?.place?.host;
  const keep = (place: BenchmarkPlace) => {
    onChange?.(
      editedHost === undefined
        ? [...places, place]
        : places.map((entry) => (entry.host === editedHost ? place : entry)),
    );
    setEdited(null);
  };
  return (
    <section aria-label="Locations" className="mb-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-base font-semibold">Locations</h3>
        <Button disabled={places.length >= mostPlaces} onClick={() => edit(null)}>
          Add a location
        </Button>
      </div>
      <ul className="m-0 list-none p-0">
        {places.map((place) => (
          <li
            key={place.host}
            className="flex flex-wrap items-center justify-between gap-2 border-0 border-t border-solid border-border py-2 first:border-t-0"
          >
            <div className="min-w-0 wrap-anywhere">
              {place.name}
              <div className="text-text-secondary">
                {place.host}, {describePorts(place)}
              </div>
            </div>
            <div className="flex gap-2">
              <Button size="small" aria-label={`Edit ${place.name}`} onClick={() => edit(place)}>
                Edit
              </Button>
              <Button
                size="small"
                danger
                aria-label={`Remove ${place.name}`}
                disabled={places.length === 1}
                onClick={() => onChange?.(places.filter(({ host }) => host !== place.host))}
              >
                Remove
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {edited && (
        <PlaceForm
          edited={edited.place}
          isOutdated={!deepEqual(places, edited.seen)}
          otherHosts={places.filter(({ host }) => host !== editedHost).map(({ host }) => host.toLowerCase())}
          onKeep={keep}
          onClose={() => setEdited(null)}
        />
      )}
    </section>
  );
}

const describePorts = ({ firstPort, lastPort }: BenchmarkPlace) =>
  firstPort === lastPort ? `port ${firstPort}` : `ports ${firstPort} to ${lastPort}`;

const usualPort = '5201';
type TypedPlace = Record<keyof BenchmarkPlace, string>;

const {
  name: nameSchema,
  host: hostSchema,
  firstPort: firstPortSchema,
  lastPort: lastPortSchema,
} = benchmarkPlaceSchema.shape;

const toPlace = ({ name, host, firstPort, lastPort }: TypedPlace): BenchmarkPlace => ({
  name: name.trim(),
  host: host.trim(),
  firstPort: toNumber(firstPort),
  lastPort: toNumber(lastPort),
});

const textRule = (schema: ZodType): FormRule => ({
  validator: (_, text: string) => {
    const { error } = schema.safeParse(text);
    return error ? Promise.reject(new Error(error.issues[0]?.message)) : Promise.resolve();
  },
});

interface PlaceFormProps {
  /** Null for a new one. */
  edited: BenchmarkPlace | null;
  /** The list was changed elsewhere meanwhile. */
  isOutdated: boolean;
  /** In lower case. */
  otherHosts: string[];
  onKeep: (place: BenchmarkPlace) => void;
  onClose: () => void;
}

function PlaceForm({ edited, isOutdated, otherHosts, onKeep, onClose }: PlaceFormProps) {
  const [form] = Form.useForm<TypedPlace>();
  useHeldPage();
  return (
    <Modal
      open
      title={edited ? 'Edit the location' : 'Add a location'}
      okText={edited ? 'Change' : 'Add'}
      onOk={() => form.submit()}
      okButtonProps={{ disabled: isOutdated }}
      onCancel={onClose}
      destroyOnHidden
    >
      {isOutdated && (
        <Alert
          className="mb-4"
          type="warning"
          showIcon
          title="The locations were changed on another page"
          description="Close this window and start again. Your entries are still here, so you can copy them."
        />
      )}
      <p className="mb-4">Changes here are saved only when you press Save on the page.</p>
      <Form
        form={form}
        name="benchmark-place"
        layout="vertical"
        initialValues={{
          name: edited?.name ?? '',
          host: edited?.host ?? '',
          firstPort: String(edited?.firstPort ?? usualPort),
          lastPort: String(edited?.lastPort ?? usualPort),
        }}
        onFinish={(typed) => onKeep(toPlace(typed))}
      >
        <Form.Item name="name" label="Name" rules={[textRule(nameSchema)]}>
          <Input autoComplete="off" />
        </Form.Item>
        <Form.Item
          name="host"
          label="iperf3 server"
          rules={[
            textRule(hostSchema),
            {
              validator: (_, text: string) =>
                otherHosts.includes(text.trim().toLowerCase())
                  ? Promise.reject(new Error('Another location already uses this server'))
                  : Promise.resolve(),
            },
          ]}
        >
          <Input autoComplete="off" autoCapitalize="none" />
        </Form.Item>
        <Form.Item name="firstPort" label="First port" rules={[numberRule(firstPortSchema)]}>
          <Input inputMode="numeric" autoComplete="off" className="max-w-40" />
        </Form.Item>
        <Form.Item
          name="lastPort"
          label="Last port"
          dependencies={['firstPort']}
          rules={[
            numberRule(lastPortSchema),
            ({ getFieldValue }) => ({
              validator: (_, text: string) =>
                toNumber(text) < toNumber(getFieldValue('firstPort') as string)
                  ? Promise.reject(new Error('The last port must not be lower than the first'))
                  : Promise.resolve(),
            }),
          ]}
        >
          <Input inputMode="numeric" autoComplete="off" className="max-w-40" />
        </Form.Item>
      </Form>
    </Modal>
  );
}
