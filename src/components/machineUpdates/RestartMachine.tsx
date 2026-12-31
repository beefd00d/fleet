import { Button, Popconfirm } from 'antd';
import { restartMachine } from '../../functions/machineUpdates';
import { useStartJob } from './useStartJob';

export function RestartMachine({ machineId }: { machineId: string }) {
  const { isStarting, start } = useStartJob();
  return (
    <Popconfirm
      title="Restart this machine now?"
      description="Everything on it stops for some minutes. Fleet waits until it answers, and compares what runs with before."
      okText="Restart now"
      cancelText="Not now"
      onConfirm={() => void start(() => restartMachine({ data: { machineId } }))}
    >
      <Button danger loading={isStarting}>
        Restart the machine
      </Button>
    </Popconfirm>
  );
}
