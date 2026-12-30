import { Typography } from 'antd';

/** A command that the owner copies, and where to run it. */
export function Command({ where, text }: { where: string; text: string }) {
  return (
    <figure className="m-0 mb-4">
      <figcaption className="mb-1 text-text-secondary">{where}</figcaption>
      <Typography.Paragraph
        copyable={{ text }}
        className="mb-0 rounded-lg border border-border p-3 font-mono break-all whitespace-pre-wrap"
      >
        {text}
      </Typography.Paragraph>
    </figure>
  );
}
