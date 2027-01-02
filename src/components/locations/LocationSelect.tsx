import { keepPreviousData, useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Select } from 'antd';
import { useState } from 'react';
import { locationSearchQuery } from '../../functions/catalog';
import { locationsQuery } from '../../functions/locationsQuery';
import { LocationForm } from './LocationForm';
import { locationText } from './locationText';
import type { LocationChoice } from '../../shared';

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

  const isSearching = searchText.trim() !== '';
  const listed = isSearching ? (found ?? []) : shortList;
  const isValueListed = !value || listed.some((place) => place.id === value.id);
  // While searching, what was found comes first, and not the place that was chosen or detected before.
  const places = isValueListed ? listed : isSearching ? [...listed, value] : [value, ...listed];
  const otherUser =
    value &&
    !value.inUse &&
    shortList.find((place) => place.inUse && place.code === value.code && place.id !== value.id);

  return (
    <div className="flex flex-col items-start gap-2">
      <Select
        id={id}
        className="w-full"
        placeholder="Type a city name"
        value={value?.id ?? null}
        loading={isFetching}
        showSearch={{ filterOption: false, onSearch: setSearchText }}
        options={places.map((place) => ({ value: place.id, label: locationText(place) }))}
        notFoundContent={isFetching ? 'Searching...' : 'No matching location'}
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
          description="The same code can exist in several countries. Give this location another code, or choose another location."
          action={
            <LocationForm location={value} trigger={<Button size="small">Change the code</Button>} onSaved={onChange} />
          }
        />
      )}
      <LocationForm
        trigger={
          <Button type="link" size="small" className="px-0">
            Add a location that is not on the list
          </Button>
        }
        onSaved={onChange}
      />
    </div>
  );
}
