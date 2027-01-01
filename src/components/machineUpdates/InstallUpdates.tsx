import { Button, Modal } from 'antd';
import { useState } from 'react';
import { installMachineUpdates } from '../../functions/machineUpdates';
import { isLeftOut, listInterruptions, type MachineUpdates, type UpdateScope } from '../../shared';
import { useStartJob } from './useStartJob';

export const installTitles: Record<UpdateScope, string> = {
  security: 'Install security updates',
  all: 'Install all updates',
};

interface Properties {
  machineId: string;
  scope: UpdateScope;
  packages: NonNullable<MachineUpdates['found']>['packages'];
}

/** Shows the packages and what they interrupt before anything happens. */
export function InstallUpdates({ machineId, scope, packages }: Properties) {
  const { isStarting, start } = useStartJob();
  const [isOpen, setIsOpen] = useState(false);
  const wanted = packages.filter(({ isSecurity }) => scope === 'all' || isSecurity);
  const leftOut = scope === 'security' ? wanted.filter(({ name }) => isLeftOut(name)) : [];
  const names = wanted.filter((entry) => !leftOut.includes(entry)).map(({ name }) => name);
  const interruptions = listInterruptions(names);
  return (
    <>
      <Button onClick={() => setIsOpen(true)}>{installTitles[scope]}</Button>
      <Modal
        open={isOpen}
        title={`${installTitles[scope]}?`}
        okText="Install"
        confirmLoading={isStarting}
        onOk={() => void start(() => installMachineUpdates({ data: { machineId, scope } }))}
        onCancel={() => setIsOpen(false)}
      >
        {names.length > 0 ? (
          <p className="max-h-60 overflow-y-auto break-words">
            {names.length}: {names.join(', ')}.
          </p>
        ) : (
          <p>Fleet knows of no waiting updates. The machine checks again before it installs.</p>
        )}
        {leftOut.length > 0 && (
          <p className="break-words">
            Skipped, because they cause longer interruptions: {leftOut.map(({ name }) => name).join(', ')}. &quot;
            {installTitles.all}
            &quot; includes them.
          </p>
        )}
        <ul className="pl-5">
          {interruptions.map((text) => (
            <li key={text}>{text}.</li>
          ))}
          <li>A service can stop briefly when its own package is updated.</li>
          <li>Updates published since the last check are installed too.</li>
          <li>The machine is not restarted, even if it needs a restart afterwards.</li>
        </ul>
      </Modal>
    </>
  );
}
