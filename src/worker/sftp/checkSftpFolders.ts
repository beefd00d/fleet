import { isFolderLate, resolveSftpPath } from '../../shared';
import type { SftpEndpoint } from '../../server/sftp/sftpSnapshot';
import type { MachineTask } from '../tasks/task';
import { asTaskOutcome, lookAtStorage } from './lookAtStorage';
import { SftpError, type SftpClient } from './sftpClient';
import { summarizeFolder } from './walkFolder';

const limitMilliseconds = 6 * 60_000;
/** All folders together. Less than the limit, so that what was found until then is saved. */
const walkMilliseconds = 5 * 60_000;

interface FolderAnswer {
  lastChangeAt: string | null;
  problem: string | null;
}

/** When the newest file came, in each folder that is watched. */
const foldersLook = {
  limitMilliseconds,
  checks: ['sftp_folders'] as const,
  work: async (client: SftpClient, { basePath, watchedFolders }: SftpEndpoint) => {
    const end = Date.now() + walkMilliseconds;
    const answers = new Map<string, FolderAnswer>();
    for (const [index, folder] of watchedFolders.entries()) {
      // A large folder must not take the time of those after it.
      const until = Date.now() + Math.max(0, end - Date.now()) / (watchedFolders.length - index);
      answers.set(folder.path, await lookAtFolder(client, basePath, folder, until));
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
        folderProblems: Object.fromEntries(
          current.watchedFolders.flatMap(({ path }) => {
            const answer = answers.get(path);
            const problem = answer ? answer.problem : 'was not looked at yet';
            return problem ? [[path, problem]] : [];
          }),
        ),
      },
    });
  },
};

async function lookAtFolder(
  client: SftpClient,
  basePath: string,
  { path, expectedEverySeconds }: Pick<SftpEndpoint['watchedFolders'][number], 'path' | 'expectedEverySeconds'>,
  until: number,
): Promise<FolderAnswer> {
  const now = new Date();
  try {
    const { newestChange, isComplete } = await summarizeFolder(client, Buffer.from(resolveSftpPath(basePath, path)), {
      until,
      now,
      onlyBackups: true,
    });
    const lastChangeAt = newestChange?.toISOString() ?? null;
    // A new file that Fleet did not get to is no missing backup.
    const isUnsure = !isComplete && isFolderLate({ expectedEverySeconds, lastChangeAt }, now);
    return {
      lastChangeAt,
      problem: isUnsure ? 'has more in it than Fleet could look at, and nothing new in that part' : null,
    };
  } catch (error) {
    if (!(error instanceof SftpError) || error.kind === 'closed' || error.kind === 'answer') throw error;
    // A folder that is gone gets no new files, so this is the alert that the owner asked for.
    return error.kind === 'missing'
      ? { lastChangeAt: null, problem: null }
      : { lastChangeAt: null, problem: error.message };
  }
}

export const checkSftpFolders: MachineTask = async (reading) =>
  asTaskOutcome(await lookAtStorage(reading, foldersLook));
