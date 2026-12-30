import { Typography } from 'antd';

export function CopyableText({ text }: { text: string }) {
  return (
    <Typography.Text copyable className="break-all">
      {text}
    </Typography.Text>
  );
}
