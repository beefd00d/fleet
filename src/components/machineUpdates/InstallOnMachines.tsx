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
        {error && <Alert type="error" showIcon title="Fleet could not read what waits on these machines" />}
        {preview ? <Preview preview={preview} /> : !error && <Spin />}
      </Modal>
    </>
  );
}

function Preview({ preview: { machines, problem } }: { preview: UpdateRunPreview }) {
  return (
    <>
      {problem && <Alert type="error" showIcon title={<LinkedText text={`${problem}.`} />} />}
      <p>One machine after the other, in this order:</p>
      <ol className="max-h-80 overflow-y-auto pl-5" aria-label="What is installed">
        {machines.map(({ id, name, packages, leftOut, interruptions }) => (
          <li key={id} className="mb-2 break-words">
            <strong>{name}</strong>
            <div>
              {packages.length > 0
                ? `${packages.length}: ${packages.join(', ')}.`
                : 'Fleet knows of none that wait. The machine looks again before it installs.'}
            </div>
            {leftOut.length > 0 && <div>Left out, because they interrupt more: {leftOut.join(', ')}.</div>}
            {interruptions.map((text) => (
              <div key={text}>{text}.</div>
            ))}
          </li>
        ))}
      </ol>
      <ul className="pl-5">
        <li>Fleet watches the first machine for 10 minutes before it goes on with the others.</li>
        <li>Each machine is checked before the next one starts. At the first problem Fleet stops.</li>
        <li>A service can stop for a moment when its own package is updated.</li>
        <li>What was published since the last look is installed too.</li>
        <li>No machine is restarted by this, also when it needs that afterwards.</li>
      </ul>
    </>
  );
}
