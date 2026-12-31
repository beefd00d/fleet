import { useNavigate } from '@tanstack/react-router';
import { Button, Modal } from 'antd';
import { useState } from 'react';
import { fixNames, startFix } from '../../functions/firewall';
import { checkDefinitions, type FixAction, type FixStart, type ShownCheck } from '../../shared';
import { useChange } from '../common/useChange';
import { NamesPreview } from '../dns/NamesPreview';
import { useStartJob } from '../machineUpdates/useStartJob';
import type { MachineTab } from '../machines/machineTabs';
import { PreviewDialog } from './PreviewDialog';

/** These have a place of their own, which shows exactly what they do and has their button. */
const tabsOfActions: Partial<Record<FixAction, MachineTab>> = {
  close_public_ssh: 'overview',
  install_updates: 'updates',
  restart_machine: 'updates',
  run_pulse_agent_role: 'usage',
};

interface FixButtonProps {
  check: Pick<ShownCheck, 'machineId' | 'machineName' | 'key' | 'title'>;
  /** Of the finding. */
  mark: string;
}

/** **Fix it**: shows what would change, and only then changes it. */
export function FixButton({ check, mark }: FixButtonProps) {
  const { fix } = checkDefinitions[check.key];
  if (fix === null) return null;
  if (fix === 'update_names') return <FixNames check={check} />;
  const tab = tabsOfActions[fix];
  return tab ? <FixElsewhere machineId={check.machineId} tab={tab} /> : <FixWithPreview check={check} mark={mark} />;
}

function FixElsewhere({ machineId, tab }: { machineId: string; tab: MachineTab }) {
  const navigate = useNavigate();
  return (
    <Button
      size="small"
      onClick={() => void navigate({ to: '/machines/$machineId', params: { machineId }, search: { tab } })}
    >
      Fix it
    </Button>
  );
}

function FixWithPreview({ check: { machineId, machineName, key, title }, mark }: FixButtonProps) {
  const change = useChange();
  const [isAsking, setIsAsking] = useState(false);
  const [start, setStart] = useState<FixStart | null>(null);
  const ask = async () => {
    setIsAsking(true);
    const result = await change(() => startFix({ data: { machineId, checkKey: key, mark } }));
    setIsAsking(false);
    if (result) setStart(result.start);
  };
  return (
    <>
      <Button size="small" loading={isAsking} onClick={() => void ask()}>
        Fix it
      </Button>
      <PreviewDialog title={`${title}: fix it on ${machineName}`} start={start} onClose={() => setStart(null)} />
    </>
  );
}

function FixNames({ check: { machineId, machineName } }: Pick<FixButtonProps, 'check'>) {
  const [isOpen, setIsOpen] = useState(false);
  const { isStarting, start } = useStartJob();
  return (
    <>
      <Button size="small" onClick={() => setIsOpen(true)}>
        Fix it
      </Button>
      <Modal
        open={isOpen}
        title={`Put the names of ${machineName} right`}
        okText="Change the records"
        confirmLoading={isStarting}
        onOk={() => void start(() => fixNames({ data: { machineId } }))}
        onCancel={() => setIsOpen(false)}
        destroyOnHidden
      >
        <NamesPreview
          machineId={machineId}
          newIdentifier={null}
          consequence="Fleet changes no record as long as this is so."
        />
      </Modal>
    </>
  );
}
