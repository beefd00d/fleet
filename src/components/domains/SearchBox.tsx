import { Input } from 'antd';

interface SearchBoxProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
}

export function SearchBox({ label, value, onChange }: SearchBoxProps) {
  return (
    <Input
      type="search"
      aria-label={label}
      placeholder={label}
      className="max-w-xs"
      allowClear
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}
