import { useQuery } from '@tanstack/react-query';
import { Alert, Modal, Spin } from 'antd';
import type { ReactNode } from 'react';
import { makePreviewedChange, previewQuery } from '../../functions/firewall';
import type { FixStart, ShownPreview } from '../../shared';
import { Command } from '../common/Command';
import { LinkedText } from '../common/LinkedText';
import { useStartJob } from '../machineUpdates/useStartJob';

const dialogWidth = 640;

interface PreviewDialogProps {
  title: string;
  /** Null while it is closed. */
  start: FixStart | null;
  onClose: () => void;
}

/** Shows exactly what a change does on the machine. Only the button in it makes the change. */
export function PreviewDialog({ title, start, onClose }: PreviewDialogProps) {
  return start?.kind === 'preview' ? (
    <ChangeDialog title={title} jobId={start.jobId} onClose={onClose} />
  ) : (
    <Modal open={start !== null} title={title} onCancel={onClose} footer={null} width={dialogWidth} destroyOnHidden>
      {start?.kind === 'by_hand' && (
        <>
          <p className="wrap-anywhere">
            <LinkedText text={start.reason} onFollow={onClose} />.
          </p>
          {start.commands.map((command) => (
            <Command key={command} where="On a command line" text={command} />
          ))}
        </>
      )}
    </Modal>
  );
}

function ChangeDialog({ title, jobId, onClose }: { title: string; jobId: string; onClose: () => void }) {
  const { data: preview = { state: 'looking' }, isError } = useQuery(previewQuery(jobId));
  const { isStarting, start } = useStartJob();
  const isPossible = preview.state === 'ready' && preview.changes.length > 0;
  return (
    <Modal
      open
      title={title}
      okText="Make this change"
      okButtonProps={{ disabled: !isPossible, danger: true }}
      confirmLoading={isStarting}
      onOk={() => void start(() => makePreviewedChange({ data: { jobId } }))}
      onCancel={onClose}
      width={dialogWidth}
      destroyOnHidden
    >
      {isError && <Alert className="mb-3" type="warning" showIcon title="Fleet does not answer" />}
      <div aria-live="polite">{describe(preview, onClose)}</div>
    </Modal>
  );
}

function describe(preview: ShownPreview, onClose: () => void): ReactNode {
  if (preview.state === 'looking') {
    return (
      <div className="flex items-center gap-2 text-text-secondary">
        <Spin size="small" /> Looking at what would change on the machine. Nothing is changed yet
      </div>
    );
  }
  if (preview.state === 'failed') {
    return (
      <Alert
        type="error"
        showIcon
        title="Fleet cannot do this"
        description={<LinkedText text={preview.problem} onFollow={onClose} />}
      />
    );
  }
  const { changes, notes } = preview;
  return (
    <>
      {changes.length === 0 ? (
        <p>
          There is nothing to change here, so it can be right already, such as after an earlier change. Fleet checks the
          machine again by itself after each change, which takes about a minute. If a finding stays after that, look at
          the machine yourself.
        </p>
      ) : (
        <>
          <p>This happens on the machine:</p>
          <TextList texts={changes} />
        </>
      )}
      {notes.length > 0 && (
        <>
          <p className="mt-3">Good to know:</p>
          <TextList texts={notes} />
        </>
      )}
    </>
  );
}

/** The first line of a text says what is done, and the others are the lines that go or come. */
function TextList({ texts }: { texts: string[] }) {
  return (
    <ul className="m-0 max-h-72 overflow-y-auto pl-5">
      {texts.map((text, index) => {
        const [first, ...lines] = text.split('\n');
        return (
          // Two of them can read the same.
          <li key={`${index} ${text}`} className="wrap-anywhere">
            {first}
            {lines.length > 0 && <pre className="my-1 text-xs whitespace-pre-wrap">{lines.join('\n')}</pre>}
          </li>
        );
      })}
    </ul>
  );
}
