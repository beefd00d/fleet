import { useQueryClient } from '@tanstack/react-query';
import { App } from 'antd';
import { machineAccessQuery, type startLoginTest, type startSetup } from '../../functions/jobs';
import { refusedLoginsBeforeWarning, type SetupStart } from '../../shared';
import { useChange } from '../common/useChange';
import { refusalQuestion } from '../jobs/LoginFields';

/** Sends a login to Fleet. Asks first when the machine refused some, because it can ban Fleet and then looks dead. */
export function useLoginStart() {
  const { modal } = App.useApp();
  const queryClient = useQueryClient();
  const change = useChange();
  return async (
    start: typeof startLoginTest | typeof startSetup,
    login: Omit<SetupStart, 'tryAnyway'>,
    success: string,
  ): Promise<{ jobId: string } | null> => {
    // Asked now, because another page or job may have been refused in the meantime.
    const access = await queryClient
      .query({ ...machineAccessQuery(login.machineId), staleTime: 0 })
      .catch(() => null);
    const refusedLogins = access?.refusedLogins ?? 0;
    const tryAnyway = refusedLogins >= refusedLoginsBeforeWarning;
    if (tryAnyway && !(await modal.confirm(refusalQuestion(refusedLogins)))) return null;
    return change(() => start({ data: { ...login, tryAnyway } }), success);
  };
}
