import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { getWebSettings } from '../server/settings';
import { describeSftp } from '../server/sftp/describeSftp';
import {
  confirmSftpHostKey,
  removeSftpAccess,
  saveSftpAccess,
  saveSftpCapacity,
  startSftpHostKeyReading,
  startSftpTest,
  unwatchFolder,
  watchFolder,
} from '../server/sftp/sftpStorage';
import { actorOf } from '../server/signIn/actorOf';
import {
  confirmSftpHostKeySchema,
  machineIdSchema,
  saveSftpAccessSchema,
  saveSftpCapacitySchema,
  unwatchFolderSchema,
  watchFolderSchema,
} from '../shared';
import { machinesKey } from './machines';
import { refreshMilliseconds } from './monitoring';

const refreshWhileWorkingMilliseconds = 2000;

/** Never has the password. */
export const fetchSftp = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => describeSftp(getDatabase(), getWebSettings(), data.machineId));

export const sftpQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'sftp'],
    queryFn: () => fetchSftp({ data: { machineId } }),
    refetchInterval: ({ state }) =>
      state.data?.storage?.job?.isActive ? refreshWhileWorkingMilliseconds : refreshMilliseconds,
  });

export const saveAccessToSftp = createServerFn({ method: 'POST' })
  .validator(saveSftpAccessSchema)
  .handler(({ data, context }) => saveSftpAccess(getDatabase(), getWebSettings(), data, actorOf(context)));

export const readFingerprintOfSftp = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data }) => startSftpHostKeyReading(getDatabase(), data.machineId));

export const confirmFingerprintOfSftp = createServerFn({ method: 'POST' })
  .validator(confirmSftpHostKeySchema)
  .handler(({ data, context }) => confirmSftpHostKey(getDatabase(), data, actorOf(context)));

export const testLoginToSftp = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data }) => startSftpTest(getDatabase(), data.machineId));

export const watchFolderOfSftp = createServerFn({ method: 'POST' })
  .validator(watchFolderSchema)
  .handler(({ data, context }) => watchFolder(getDatabase(), data, actorOf(context)));

export const unwatchFolderOfSftp = createServerFn({ method: 'POST' })
  .validator(unwatchFolderSchema)
  .handler(({ data, context }) => unwatchFolder(getDatabase(), data, actorOf(context)));

export const saveSizeOfSftp = createServerFn({ method: 'POST' })
  .validator(saveSftpCapacitySchema)
  .handler(({ data, context }) => saveSftpCapacity(getDatabase(), data, actorOf(context)));

export const removeAccessToSftp = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data, context }) => removeSftpAccess(getDatabase(), getWebSettings(), data.machineId, actorOf(context)));
