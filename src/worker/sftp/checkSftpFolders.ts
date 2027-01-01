import { isFolderLate, notLookedAt, resolveSftpPath } from '../../shared';
import type { SftpEndpoint } from '../../server/sftp/sftpSnapshot';
import type { MachineTask } from '../tasks/task';
import { asTaskOutcome, lookAtStorage } from './lookAtStorage';
import { SftpError, type SftpClient } from './sftpClient';
import { mostEntries, mostWalkBytes, summarizeFolder } from './walkFolder';

const limitMilliseconds = 6 * 60_000;
/** All folders together. Less than the limit, so that what was found until then is saved. */
const walkMilliseconds = 5 * 60_000;

interface FolderAnswer {
  lastChangeAt: string | null;
  problem: string | null;
  hasClosedParts: boolean;
}

/** When the newest file came, in each folder that is watched. */
const foldersLook = {
  limitMilliseconds,
  checks: ['sftp_folders'] as const,
  work: async (client: SftpClient, { basePath, watchedFolders }: SftpEndpoint) => {
    const end = Date.now() + walkMilliseconds;
    const answers = new Map<string, FolderAnswer>();
    for (const [index, folder] of watchedFolders.entries()) {
      // A large folder must not take what those after it need, and can have what those before it left.
      const shareOf = (left: number) => Math.max(0, Math.floor(left / (watchedFolders.length - index)));
      const limits = {
        until: Date.now() + shareOf(end - Date.now()),
        entryLimit: shareOf(mostEntries - client.receivedEntries),
        byteLimit: shareOf(mostWalkBytes - client.receivedBytes),
      };
      answers.set(folder.path, await lookAtFolder(client, basePath, folder, limits));
    }
    return (current: SftpEndpoint) => ({
      endpoint: {
        watchedFolders: current.watchedFolders.map((folder) => {
          const answer = answers.get(folder.path);
          return answer && !answer.problem ? { ...folder, lastChangeAt: answer.lastChangeAt } : folder;
        }),
      },
      snapshot: {
        foldersReadAt: new Date().toISOString(),
        foldersWithClosedParts: current.watchedFolders
          .map(({ path }) => path)
          .filter((path) => answers.get(path)?.hasClosedParts),
        folderProblems: current.watchedFolders.flatMap(({ path }) => {
          const answer = answers.get(path);
          const problem = answer ? answer.problem : notLookedAt;
          return problem ? [{ path, text: problem }] : [];
        }),
      },
    });
  },
};

async function lookAtFolder(
  client: SftpClient,
  basePath: string,
  { path, expectedEverySeconds }: Pick<SftpEndpoint['watchedFolders'][number], 'path' | 'expectedEverySeconds'>,
  limits: { until: number; entryLimit: number; byteLimit: number },
): Promise<FolderAnswer> {
  const now = new Date();
  try {
    const { newestChange, isComplete, hasClosedParts } = await summarizeFolder(
      client,
      Buffer.from(resolveSftpPath(basePath, path)),
      {
        ...limits,
        now,
        onlyBackups: true,
      },
    );
    const lastChangeAt = newestChange?.toISOString() ?? null;
    // A new file that Fleet did not get to is no missing backup.
    const isUnsure = !isComplete && isFolderLate({ expectedEverySeconds, lastChangeAt }, now);
    return {
      lastChangeAt,
      hasClosedParts,
      problem: isUnsure ? 'contains more than Fleet could check, and the part it checked has nothing new' : null,
    };
  } catch (error) {
    if (!(error instanceof SftpError) || error.kind === 'closed' || error.kind === 'answer') throw error;
    // A folder that is gone gets no new files, so this is the alert that the owner asked for.
    return error.kind === 'missing'
      ? { lastChangeAt: null, problem: null, hasClosedParts: false }
      : { lastChangeAt: null, problem: error.message, hasClosedParts: false };
  }
}

export const checkSftpFolders: MachineTask = async (reading) =>
  asTaskOutcome(await lookAtStorage(reading, foldersLook));
