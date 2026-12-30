import { keepPreviousData, useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Select } from 'antd';
import { useState } from 'react';
import { locationSearchQuery } from '../../functions/catalog';
import { locationsQuery } from '../../functions/locationsQuery';
import type { LocationChoice } from '../../server/locations/searchLocations';
import { LocationForm } from './LocationForm';
import { locationText } from './locationText';

interface LocationSelectProps {
  id: string;
  value: LocationChoice | null;
  onChange: (location: LocationChoice) => void;
}

/** Shows the common places first. Typing searches all of them. */
export function LocationSelect({ id, value, onChange }: LocationSelectProps) {
  const [searchText, setSearchText] = useState('');
  const { data: shortList } = useSuspenseQuery(locationsQuery());
  const { data: found, isFetching } = useQuery({
    ...locationSearchQuery(searchText),
    placeholderData: keepPreviousData,
  });

  const listed = searchText.trim() === '' ? shortList : (found ?? []);
  const places = value && !listed.some((place) => place.id === value.id) ? [value, ...listed] : listed;
  const otherUser =
    value &&
    !value.inUse &&
    shortList.find((place) => place.inUse && place.code === value.code && place.id !== value.id);

  return (
    <div className="flex flex-col items-start gap-2">
      <Select
        id={id}
        className="w-full"
        placeholder="Type the name of a city"
        value={value?.id ?? null}
        loading={isFetching}
        showSearch={{ filterOption: false, onSearch: setSearchText }}
        options={places.map((place) => ({ value: place.id, label: locationText(place) }))}
        notFoundContent={isFetching ? 'Searching...' : 'No such place'}
        onChange={(chosenId) => {
          const chosen = places.find((place) => place.id === chosenId);
          if (chosen) onChange(chosen);
        }}
      />
      {value && otherUser && (
        <Alert
          type="warning"
          showIcon
          title={`${locationText(otherUser)} already uses the code ${value.code}`}
          description="Codes repeat between countries. Give this place another code, or choose another place."
          action={
            <LocationForm location={value} trigger={<Button size="small">Change the code</Button>} onSaved={onChange} />
          }
        />
      )}
      <LocationForm
        trigger={
          <Button type="link" size="small" className="px-0">
            Add a place that is not on the list
          </Button>
        }
        onSaved={onChange}
      />
    </div>
  );
}
