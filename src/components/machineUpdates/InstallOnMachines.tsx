import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Modal, Spin } from 'antd';
import { useState } from 'react';
import { installUpdatesOnMachines, updateRunPreviewQuery } from '../../functions/machineUpdates';
import type { UpdateRunPreview, UpdateScope } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { installTitles } from './InstallUpdates';
import { useStartJob } from './useStartJob';

/** Shows what is installed on each of the chosen machines, and what that interrupts, before anything happens. */
export function InstallOnMachines({ machineIds, scope }: { machineIds: string[]; scope: UpdateScope }) {
  const { isStarting, start } = useStartJob();
  const [isOpen, setIsOpen] = useState(false);
  const { data: preview, error } = useQuery({ ...updateRunPreviewQuery({ machineIds, scope }), enabled: isOpen });
  return (
    <>
      <Button disabled={machineIds.length === 0} onClick={() => setIsOpen(true)}>
        {installTitles[scope]}
      </Button>
      <Modal
        open={isOpen}
        title={`${installTitles[scope]} on ${machineIds.length === 1 ? '1 machine' : `${machineIds.length} machines`}?`}
        okText="Install"
        okButtonProps={{ disabled: !preview || preview.problem !== null }}
        confirmLoading={isStarting}
        onOk={() => void start(() => installUpdatesOnMachines({ data: { machineIds, scope } }))}
        onCancel={() => setIsOpen(false)}
      >
        {error && (
          <Alert type="error" showIcon title="Fleet could not read which updates are waiting on these machines" />
        )}
        {preview ? <Preview preview={preview} /> : !error && <Spin />}
      </Modal>
    </>
  );
}

function Preview({ preview: { machines, problem } }: { preview: UpdateRunPreview }) {
  return (
    <>
      {problem && <Alert type="error" showIcon title={<LinkedText text={`${problem}.`} />} />}
      <p>One machine at a time, in this order:</p>
      <ol className="max-h-80 overflow-y-auto pl-5" aria-label="What is installed">
        {machines.map(({ id, name, packages, leftOut, interruptions }) => (
          <li key={id} className="mb-2 break-words">
            <strong>{name}</strong>
            <div>
              {packages.length > 0
                ? `${packages.length}: ${packages.join(', ')}.`
                : 'Fleet knows of no waiting updates. The machine checks again before it installs.'}
            </div>
            {leftOut.length > 0 && <div>Skipped, because they cause longer interruptions: {leftOut.join(', ')}.</div>}
            {interruptions.map((text) => (
              <div key={text}>{text}.</div>
            ))}
          </li>
        ))}
      </ol>
      <ul className="pl-5">
        <li>Fleet watches the first machine for 10 minutes before it continues with the others.</li>
        <li>Each machine is checked before the next one starts. Fleet stops at the first problem.</li>
        <li>A service can stop briefly when its own package is updated.</li>
        <li>Updates published since the last check are installed too.</li>
        <li>This does not restart any machine, even if one needs a restart afterwards.</li>
      </ul>
    </>
  );
}
