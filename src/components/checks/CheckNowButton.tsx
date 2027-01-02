import { Button } from 'antd';
import { checkNow } from '../../functions/checks';
import { useChange } from '../common/useChange';
import { useToast } from '../notifications/useToast';

const secondsToRead = 8;

/** All machines without `machineId`. */
export function CheckNowButton({
  machineId = null,
  isChecking,
  label = 'Check now',
}: {
  machineId?: string | null;
  isChecking: boolean;
  label?: string;
}) {
  const change = useChange();
  const toast = useToast();
  const check = async () => {
    const result = await change(() => checkNow({ data: { machineId } }));
    if (result) toast.longSuccess(result.message, secondsToRead);
  };
  return (
    <Button loading={isChecking} onClick={() => void check()}>
      {label}
    </Button>
  );
}
