import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { listEvents } from '../server/events/events';
import { queueNamesUpdate } from '../server/jobs/changeJobs';
import {
  addAddress,
  findAddressProblem,
  isWaitingForAddress,
  listPrivateOwners,
  nothingDetected,
  labelAddress,
  makeAddressPrimary,
  removeAddress,
  type DetectedLocation,
} from '../server/machines/addresses';
import { addMachine, cancelOrder } from '../server/machines/addMachine';
import { changeHosting } from '../server/machines/changeHosting';
import { assignMachine, updateMachine } from '../server/machines/changeMachine';
import { listMachines } from '../server/machines/listMachines';
import { readMachine } from '../server/machines/readMachine';
import { lookUpLocation } from '../server/locations/suggestLocation';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import {
  addAddressSchema,
  addMachineSchema,
  addressIdSchema,
  checkAddressSchema,
  assignMachineSchema,
  changeHostingSchema,
  labelAddressSchema,
  machineIdSchema,
  findSameAddressSchema,
  needsPublicAddress,
  noInputSchema,
  updateMachineSchema,
} from '../shared';
import { refreshMilliseconds } from './monitoring';

export const fetchMachines = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => listMachines(getDatabase()));

export const fetchMachine = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => readMachine(getDatabase(), data.machineId));

export const fetchMachineEvents = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => listEvents(getDatabase(), data.machineId));

/** Every list and page of machines starts with this key, so that one call refreshes them all after a change. */
export const machinesKey = ['machines'];

export const machinesQuery = () =>
  queryOptions({
    queryKey: [...machinesKey, 'list'],
    queryFn: () => fetchMachines(),
    refetchInterval: refreshMilliseconds,
  });

export const machineQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId],
    queryFn: () => fetchMachine({ data: { machineId } }),
  });

export const machineEventsQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'events'],
    queryFn: () => fetchMachineEvents({ data: { machineId } }),
  });

/** For reference only. A machine can be added without it, so a lookup that fails changes nothing. */
async function lookUpAddress(address: string): Promise<DetectedLocation> {
  try {
    const { detected, source } = await lookUpLocation(getDatabase(), getWebSettings(), { address });
    return { detectedLocation: detected, detectedLocationSource: source };
  } catch {
    return nothingDetected;
  }
}

export const addNewMachine = createServerFn({ method: 'POST' })
  .validator(addMachineSchema)
  .handler(async ({ data, context }) =>
    addMachine(getDatabase(), data, {
      actor: actorOf(context),
      ...('address' in data && data.address && data.hosting !== 'home'
        ? await lookUpAddress(data.address)
        : nothingDetected),
    }),
  );

/** `problem` says why a new machine cannot have this address, or is null. */
export const checkNewAddress = createServerFn({ method: 'GET' })
  .validator(checkAddressSchema)
  .handler(({ data: { address, ...machine } }) => ({
    problem: findAddressProblem(getDatabase(), address, { mustBePublic: needsPublicAddress(machine) }),
  }));

/** The names of the other machines with the same private address. */
export const fetchSameAddress = createServerFn({ method: 'GET' })
  .validator(findSameAddressSchema)
  .handler(({ data }) => listPrivateOwners(getDatabase(), data.address, data.machineId));

export const cancelMachineOrder = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data, context }) => cancelOrder(getDatabase(), data.machineId, actorOf(context)));

export const saveMachine = createServerFn({ method: 'POST' })
  .validator(updateMachineSchema)
  .handler(({ data, context }) => updateMachine(getDatabase(), data, actorOf(context)));

export const saveAssignment = createServerFn({ method: 'POST' })
  .validator(assignMachineSchema)
  .handler(({ data, context }) => {
    const actor = actorOf(context);
    return assignMachine(getDatabase(), data, actor, (transaction) =>
      queueNamesUpdate(transaction, data.machineId, { actor, settings: getWebSettings() }),
    );
  });

export const saveHosting = createServerFn({ method: 'POST' })
  .validator(changeHostingSchema)
  .handler(({ data, context }) => changeHosting(getDatabase(), data, actorOf(context)));

export const addMachineAddress = createServerFn({ method: 'POST' })
  .validator(addAddressSchema)
  .handler(async ({ data, context }) =>
    addAddress(getDatabase(), data, {
      actor: actorOf(context),
      // Only an order gets its place from the lookup. Another machine has one, and can be at home.
      ...(isWaitingForAddress(getDatabase(), data.machineId) ? await lookUpAddress(data.address) : nothingDetected),
    }),
  );

export const saveAddressLabel = createServerFn({ method: 'POST' })
  .validator(labelAddressSchema)
  .handler(({ data, context }) => labelAddress(getDatabase(), data.addressId, data.label, actorOf(context)));

export const chooseMainAddress = createServerFn({ method: 'POST' })
  .validator(addressIdSchema)
  .handler(({ data, context }) => makeAddressPrimary(getDatabase(), data.addressId, actorOf(context)));

export const removeMachineAddress = createServerFn({ method: 'POST' })
  .validator(addressIdSchema)
  .handler(({ data, context }) => removeAddress(getDatabase(), data.addressId, actorOf(context)));
