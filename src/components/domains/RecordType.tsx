import { Tag } from 'antd';

/** Ant Design has each of these for light and dark. A type that is not here is grey. */
const typeColors: Readonly<Record<string, string>> = {
  A: 'blue',
  AAAA: 'cyan',
  CNAME: 'green',
  ALIAS: 'lime',
  MX: 'orange',
  TXT: 'purple',
  NS: 'volcano',
  SRV: 'geekblue',
  CAA: 'magenta',
  SOA: 'gold',
};

/** The type of a DNS record. It has the same color everywhere. */
export function RecordType({ type }: { type: string }) {
  return (
    <Tag color={typeColors[type]} className="me-0">
      {type}
    </Tag>
  );
}
