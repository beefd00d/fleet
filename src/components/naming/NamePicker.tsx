import { ReloadOutlined } from '@ant-design/icons';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Button, Input, Radio, Space } from 'antd';
import { useState } from 'react';
import { suggestNames } from '../../functions/namingContract';

const namesOffered = 5;

interface NamePickerProps {
  id: string;
  roles: string[];
  locationId: string;
  value: string;
  onChange: (name: string) => void;
}

/** Offers unused names, and takes any other one that the owner types. */
export function NamePicker({ id, roles, locationId, value, onChange }: NamePickerProps) {
  const [round, setRound] = useState(0);
  const { data: names = [], isFetching } = useQuery({
    queryKey: ['names', roles, locationId, round],
    queryFn: () => suggestNames({ data: { roles, locationId, count: namesOffered } }),
    placeholderData: keepPreviousData,
    // Loading them again would swap the names under the owner's finger.
    staleTime: 'static',
    // Forgotten with the form, because the next machine must not be offered a name that is taken by then.
    gcTime: 0,
  });
  return (
    <div className="flex flex-col gap-3">
      <Space wrap>
        <Radio.Group
          name="suggested-name"
          aria-label="Suggested names"
          value={value}
          options={names}
          onChange={(event) => onChange(event.target.value as string)}
        />
        <Button icon={<ReloadOutlined />} loading={isFetching} onClick={() => setRound(round + 1)}>
          Other names
        </Button>
      </Space>
      <Input
        id={id}
        placeholder="Or type a name"
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={(event) => onChange(event.target.value.trim().toLowerCase())}
      />
    </div>
  );
}
