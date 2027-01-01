import type { SftpEndpoint } from '../../server/sftp/sftpSnapshot';
import type { MachineTask } from '../tasks/task';
import { asTaskOutcome, lookAtStorage } from './lookAtStorage';
import { isOwnFolder, type SftpClient, type SftpEntry } from './sftpClient';

const limitMilliseconds = 60_000;
/** Enough to show that listing works, and to choose folders from. */
const mostListed = 1000;
const mostFoldersToChoose = 200;
const longestOfferedName = 255;
const othersCanWrite = 0o002;
const ownerCanWrite = 0o200;
/** A name with one of these could look like another, or is no text at all. Fleet then does not offer it. */
const unclearName = /[\p{C}\p{Zl}\p{Zp}\ufffd]/u;

const canBeWritten = ({ permissions, owner }: SftpEntry, username: string) =>
  permissions !== null &&
  ((permissions & othersCanWrite) !== 0 || ((permissions & ownerCanWrite) !== 0 && owner === username));

/**
 * Whether this login can change files there, without trying it. Null when the server does not say enough, which is true of most servers
 * that are not a newer OpenSSH.
 */
function isReadOnly(client: SftpClient, folders: SftpEntry[], isFilesystemReadOnly: boolean, username: string) {
  if (isFilesystemReadOnly || client.offersChanges === false) return true;
  return client.offersChanges && folders.some((folder) => canBeWritten(folder, username)) ? false : null;
}

/** Logs in and lists the folder, which is all that the login check does. */
export const loginLook = {
  limitMilliseconds,
  checks: [],
  work: async (client: SftpClient, { basePath, username }: SftpEndpoint, connectMilliseconds: number) => {
    const startedAt = performance.now();
    const base = Buffer.from(basePath);
    const entries: SftpEntry[] = [];
    for await (const part of client.list(base)) {
      entries.push(...part);
      if (entries.length >= mostListed) break;
    }
    const listMilliseconds = Math.round(performance.now() - startedAt);
    const space = await client.readSpace(base);
    const folders = entries.filter(({ kind }) => kind === 'folder');
    const readOnly = isReadOnly(client, folders, space?.isReadOnly ?? false, username);
    const foundFolders = folders
      .filter((folder) => !isOwnFolder(folder))
      .map(({ name }) => name.toString())
      .filter((name) => name.length <= longestOfferedName && !unclearName.test(name))
      .sort()
      .slice(0, mostFoldersToChoose);
    const lastLogin = { at: new Date().toISOString(), connectMilliseconds, listMilliseconds };
    return () => ({ endpoint: { readOnly }, snapshot: { lastLogin, foundFolders } });
  },
};

export const checkSftpLogin: MachineTask = async (reading) => asTaskOutcome(await lookAtStorage(reading, loginLook));
