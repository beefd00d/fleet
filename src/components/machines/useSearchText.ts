import { useEffect, useState } from 'react';
import type { MachineSearch } from './machineFilters';

const pauseMilliseconds = 250;

/**
 * Keeps the search while it is typed, and puts it into the address of the page after a short pause. The address changes
 * too late to be the value of the field itself: the cursor would jump to the end.
 */
export function useSearchText(search: MachineSearch, onSearch: (search: MachineSearch) => void) {
  const inAddress = search.text ?? '';
  const [text, setText] = useState(inAddress);
  const [sent, setSent] = useState(inAddress);
  const [known, setKnown] = useState(inAddress);
  if (inAddress !== known) {
    setKnown(inAddress);
    // Something else changed the address, such as a link to the dashboard.
    if (inAddress !== sent) setText(inAddress);
    setSent(inAddress);
  }
  useEffect(() => {
    if (text === inAddress) return undefined;
    const timer = setTimeout(() => {
      setSent(text);
      onSearch({ ...search, text: text || undefined });
    }, pauseMilliseconds);
    return () => clearTimeout(timer);
  }, [text, inAddress, search, onSearch]);
  return { text, setText };
}
