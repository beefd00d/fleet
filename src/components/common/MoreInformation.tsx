import { InfoCircleOutlined } from '@ant-design/icons';
import { Button, Popover } from 'antd';
import type { ReactNode } from 'react';

interface MoreInformationProps {
  title: string;
  /** The name of the icon. */
  label: string;
  children: ReactNode;
}

/** An icon for what is rarely needed. Opens when the mouse is over it, and with a tap on a phone. */
export function MoreInformation({ title, label, children }: MoreInformationProps) {
  return (
    <Popover
      trigger={['hover', 'click']}
      placement="bottomRight"
      title={title}
      content={children}
      styles={{ root: { maxWidth: 'min(28rem, calc(100vw - 32px))' } }}
    >
      <Button type="text" icon={<InfoCircleOutlined />} aria-label={label} className="shrink-0" />
    </Popover>
  );
}

/** A short text below a graph or a table, with the rest behind an icon. */
export function NoteWithMore({ title, more, children }: { title: string; more: string[]; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-2 text-text-secondary">
      <div className="py-1">{children}</div>
      <MoreInformation title={title} label={title}>
        <ul className="m-0 pl-4">
          {more.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      </MoreInformation>
    </div>
  );
}
