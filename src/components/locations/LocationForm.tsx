import { ModalForm, ProFormText } from '@ant-design/pro-components';
import type { ReactElement } from 'react';
import { saveLocation } from '../../functions/locations';
import { useChange } from '../common/useChange';
import type { LocationChoice } from '../../shared';

interface LocationValues {
  city: string;
  region?: string;
  country: string;
  code: string;
}

interface LocationFormProps {
  /** The place to change. Without it the form adds a new one. */
  location?: LocationChoice;
  trigger: ReactElement;
  onSaved: (location: LocationChoice) => void;
}

/** For a place that the list does not have, or whose code another place already uses. */
export function LocationForm({ location, trigger, onSaved }: LocationFormProps) {
  const change = useChange();
  const save = async ({ city, region, country, code }: LocationValues) => {
    const data = { ...(location && { id: location.id }), city, region: region?.trim() || null, country, code };
    const result = await change(() => saveLocation({ data }), 'Location saved');
    if (result) onSaved(result.location);
    return Boolean(result);
  };
  return (
    <ModalForm<LocationValues>
      name={location ? 'location' : 'new-location'}
      title={location ? 'Edit this location' : 'Add a location'}
      trigger={trigger}
      width={480}
      initialValues={location && { ...location, region: location.region ?? undefined }}
      modalProps={{ destroyOnHidden: true }}
      submitter={{ searchConfig: { submitText: 'Save location', resetText: 'Cancel' } }}
      onFinish={save}
    >
      <ProFormText name="city" label="City" rules={[{ required: true }]} />
      <ProFormText name="region" label="Region or state" />
      <ProFormText
        name="country"
        label="Country"
        placeholder="US"
        rules={[{ required: true, pattern: /^[A-Z]{2}$/, message: 'Use two capital letters, such as US' }]}
      />
      <ProFormText
        name="code"
        label="Code"
        placeholder="nyc"
        extra="The last part of the identifier, such as nyc in app01.nyc. Each code can belong to only one location at a time."
        rules={[{ required: true, pattern: /^[a-z0-9]{3}$/, message: 'Use three lowercase letters or digits' }]}
      />
    </ModalForm>
  );
}
