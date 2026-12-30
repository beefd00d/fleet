import { FilterOutlined } from '@ant-design/icons';
import { Badge, Button, Drawer, Form, Select } from 'antd';
import { useState } from 'react';
import type { MachineSummary } from '../../server/machines/listMachines';
import { listFilterOptions, machineFilters, type MachineSearch } from './machineFilters';

interface MachineFiltersProps {
  machines: MachineSummary[];
  search: MachineSearch;
  onSearch: (search: MachineSearch) => void;
}

/** The same filters on a computer and a phone, also for columns that are hidden. They work at once. */
export function MachineFilters({ machines, search, onSearch }: MachineFiltersProps) {
  const [isOpen, setIsOpen] = useState(false);
  const inUse = machineFilters.filter(({ key }) => search[key]?.length).length;
  return (
    <>
      <Badge count={inUse} size="small" color="blue">
        <Button icon={<FilterOutlined />} onClick={() => setIsOpen(true)}>
          Filters
        </Button>
      </Badge>
      <Drawer title="Filters" open={isOpen} onClose={() => setIsOpen(false)} size={320}>
        <Form layout="vertical">
          {machineFilters.map((filter) => (
            <Form.Item key={filter.key} label={filter.label} htmlFor={`filter-${filter.key}`}>
              <Select
                id={`filter-${filter.key}`}
                mode="multiple"
                allowClear
                placeholder="All"
                value={search[filter.key] ?? []}
                options={listFilterOptions(machines, filter).map((value) => ({ value, label: value }))}
                onChange={(values) => onSearch({ ...search, [filter.key]: values.length === 0 ? undefined : values })}
              />
            </Form.Item>
          ))}
        </Form>
      </Drawer>
    </>
  );
}
