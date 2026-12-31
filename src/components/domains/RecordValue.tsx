import { CopyableAddress } from '../common/CopyableAddress';

interface RecordValueProps {
  type: string;
  content: string;
  prio: number | null;
}

export const RecordValue = ({ type, content, prio }: RecordValueProps) =>
  type === 'A' || type === 'AAAA' ? (
    <CopyableAddress address={content} />
  ) : (
    <span className="font-mono break-all">{prio === null ? content : `${prio} ${content}`}</span>
  );
