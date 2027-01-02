import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { getWebSettings } from '../server/settings';
import { readCentralRegistration } from '../server/setup/readCentralRegistration';
import { registerCentralMachine } from '../server/setup/registerCentralMachine';
import { actorOf } from '../server/signIn/actorOf';
import { noInputSchema, registerCentralMachineSchema } from '../shared';

const fetchFleetHost = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => readCentralRegistration(getDatabase(), getWebSettings()));

export const fleetHostQuery = () => queryOptions({ queryKey: ['fleetHost'], queryFn: () => fetchFleetHost() });

export const registerFleetHost = createServerFn({ method: 'POST' })
  .validator(registerCentralMachineSchema)
  .handler(({ data, context }) => registerCentralMachine(getDatabase(), data, getWebSettings(), actorOf(context)));
