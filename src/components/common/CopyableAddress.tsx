import { Typography } from 'antd';

/** An IP address with a button to copy it. Every address that the owner may need elsewhere is shown with this. */
export function CopyableAddress({ address }: { address: string }) {
  return (
    <Typography.Text copyable className="font-mono break-all">
      {address}
    </Typography.Text>
  );
}
