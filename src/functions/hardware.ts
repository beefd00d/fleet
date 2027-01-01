import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { describeHardware, readHardwareNow as readNow } from '../server/hardware/describeHardware';
import { actorOf } from '../server/signIn/actorOf';
import { machineIdSchema } from '../shared';
import { machinesKey } from './machines';

/** While Fleet reads it, so that the result shows by itself. */
const refreshMilliseconds = 3000;

export const fetchHardware = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => describeHardware(getDatabase(), data.machineId));

export const hardwareQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'hardware'],
    queryFn: () => fetchHardware({ data: { machineId } }),
    refetchInterval: ({ state }) => (state.data?.isReading ? refreshMilliseconds : false),
  });

export const readHardwareNow = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data, context }) => readNow(getDatabase(), { machineId: data.machineId, actor: actorOf(context) }));
