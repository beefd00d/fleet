import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { acceptCheck as accept, startFirewallChecks as startFirewall } from '../server/checks/accept';
import { chooseOutsideMachine as choose, readOutsideMachine } from '../server/checks/outsideMachine';
import { checkNow as check, readChecksPage, readMachineChecks } from '../server/checks/readChecks';
import { getDatabase } from '../server/database';
import { saveFormChange } from '../server/savedSettings';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import {
  acceptCheckSchema,
  checkNowSchema,
  chooseOutsideMachineSchema,
  machineIdSchema,
  noInputSchema,
} from '../shared';

const checksKey = ['checks'];
/** While a check runs, so that its result shows by itself. */
const refreshMilliseconds = 3000;
const refreshWhileChecking = ({ state }: { state: { data?: { isChecking: boolean } | undefined } }) =>
  state.data?.isChecking ? refreshMilliseconds : false;

export const fetchChecks = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => readChecksPage(getDatabase()));

export const checksQuery = () =>
  queryOptions({
    queryKey: [...checksKey, 'all'],
    queryFn: () => fetchChecks(),
    refetchInterval: refreshWhileChecking,
  });

export const fetchMachineChecks = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => readMachineChecks(getDatabase(), data.machineId));

export const machineChecksQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...checksKey, machineId],
    queryFn: () => fetchMachineChecks({ data: { machineId } }),
    refetchInterval: refreshWhileChecking,
  });

export const checkNow = createServerFn({ method: 'POST' })
  .validator(checkNowSchema)
  .handler(({ data, context }) =>
    check(getDatabase(), {
      machineId: data.machineId,
      actor: actorOf(context),
      auditDirectory: getWebSettings().FLEET_AUDIT_DIRECTORY,
    }),
  );

export const acceptCheck = createServerFn({ method: 'POST' })
  .validator(acceptCheckSchema)
  .handler(({ data, context }) => accept(getDatabase(), data, actorOf(context)));

export const startFirewallChecks = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data, context }) => startFirewall(getDatabase(), data.machineId, actorOf(context)));

export const fetchOutsideMachine = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => readOutsideMachine(getDatabase(), getWebSettings().FLEET_ADMIN_USER));

export const outsideMachineQuery = () =>
  queryOptions({ queryKey: [...checksKey, 'outside-machine'], queryFn: () => fetchOutsideMachine() });

export const chooseOutsideMachine = createServerFn({ method: 'POST' })
  .validator(chooseOutsideMachineSchema)
  .handler(({ data }) => {
    const { chosen } = readOutsideMachine(getDatabase(), getWebSettings().FLEET_ADMIN_USER);
    return saveFormChange(data, chosen?.id ?? null, (machineId) => choose(getDatabase(), machineId));
  });
