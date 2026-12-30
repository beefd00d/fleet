import type { ColumnsState } from '@ant-design/pro-components';
import { useEffect, useState } from 'react';
import { z } from 'zod';

// Raise the number when columns are added, removed or renamed.
const storageKey = 'fleet-machine-columns-1';

type ColumnChoice = Record<string, ColumnsState>;

const columnChoiceSchema: z.ZodType<ColumnChoice> = z.record(
  z.string(),
  z.object({
    show: z.boolean().optional(),
    fixed: z.enum(['left', 'right']).optional(),
    order: z.number().optional(),
  }),
);

function readStored(): ColumnChoice | null {
  try {
    return columnChoiceSchema.parse(JSON.parse(localStorage.getItem(storageKey) ?? 'null'));
  } catch {
    // Nothing stored, or something that this version cannot read. The columns are then as at first.
    return null;
  }
}

/**
 * Keeps the owner's choice of columns in the browser. ProTable can do this too, but it reads the choice while the
 * page starts, and then the first picture differs from what the server sent.
 */
export function useColumnChoice(initial: ColumnChoice) {
  const [value, setValue] = useState(initial);
  useEffect(() => {
    const stored = readStored();
    // oxlint-disable-next-line react/set-state-in-effect -- after the first picture on purpose: see above
    if (stored) setValue(stored);
  }, []);
  return {
    value,
    // What the button "Reset" goes back to.
    defaultValue: initial,
    onChange: (choice: ColumnChoice) => {
      // ProTable also reports what it was just given. At the start that would replace the stored choice.
      if (choice === value) return;
      localStorage.setItem(storageKey, JSON.stringify(choice));
      // ProTable calls this while it renders, when React does not allow another component to change.
      queueMicrotask(() => setValue(choice));
    },
  };
}
