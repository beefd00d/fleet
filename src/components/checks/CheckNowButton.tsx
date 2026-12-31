import { Button } from 'antd';
import { checkNow } from '../../functions/checks';
import { useChange } from '../common/useChange';

/** All machines without `machineId`. */
export function CheckNowButton({ machineId = null, isChecking }: { machineId?: string | null; isChecking: boolean }) {
  const change = useChange();
  return (
    <Button
      loading={isChecking}
      onClick={() => void change(() => checkNow({ data: { machineId } }), 'Fleet checks now. This can take 3 minutes')}
    >
      Check now
    </Button>
  );
}
