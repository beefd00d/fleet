import { Form, Select } from 'antd';
import type { DomainRow } from '../../shared';
import { withoutDomain } from './recordText';

type NamedDomain = Pick<DomainRow, 'id' | 'name'>;

/** For a name that was typed with a whole domain, when another domain is chosen. Without it both would be in the name. */
export const rejectOtherDomain = (domains: readonly NamedDomain[], chosenName: string | undefined) => ({
  validator: (_: unknown, text: string | undefined) => {
    const typed = withoutDomain(text ?? '', chosenName);
    const other = domains.find(({ name }) => name !== chosenName && typed !== withoutDomain(typed, name));
    return other && chosenName
      ? Promise.reject(new Error(`This name belongs to ${other.name}, but ${chosenName} is selected`))
      : Promise.resolve();
  },
});

/** The domain that a new name or record is made in. */
export const DomainField = ({ domains }: { domains: readonly NamedDomain[] }) => (
  <Form.Item name="domainId" label="Domain" rules={[{ required: true, message: 'Choose a domain' }]}>
    <Select
      showSearch={{ optionFilterProp: 'label' }}
      placeholder="Choose a domain"
      options={domains.map(({ id, name }) => ({ value: id, label: name }))}
    />
  </Form.Item>
);
