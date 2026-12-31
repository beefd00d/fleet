import { Form, Select } from 'antd';
import type { DomainRow } from '../../shared';

/** The domain that a new name or record is made in. */
export const DomainField = ({ domains }: { domains: readonly Pick<DomainRow, 'id' | 'name'>[] }) => (
  <Form.Item name="domainId" label="Domain" rules={[{ required: true, message: 'Choose a domain' }]}>
    <Select
      showSearch={{ optionFilterProp: 'label' }}
      placeholder="Choose a domain"
      options={domains.map(({ id, name }) => ({ value: id, label: name }))}
    />
  </Form.Item>
);
