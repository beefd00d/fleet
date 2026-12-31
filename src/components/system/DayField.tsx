import { Input } from 'antd';

interface DayFieldProps {
  label: string;
  /** As `2026-12-31`, or empty. */
  value: string;
  max?: string | undefined;
  onChange: (day: string) => void;
}

/** The browser's own field for a date, which also works well on a phone. */
export function DayField({ label, value, max, onChange }: DayFieldProps) {
  return (
    <label className="flex items-center gap-2">
      {label}
      <Input type="date" className="w-40" value={value} max={max} onChange={({ target }) => onChange(target.value)} />
    </label>
  );
}
