import {
  describeExpectation,
  describeFolder,
  describeSftpSpace,
  findFolderProblem,
  formatBytes,
  isFolderLate,
  type sftpCheckKeys,
  type SftpProblem,
} from '../../../shared';
import { formatMoment } from '../../formatMoment';
import { makeId, type Judge, type ObservedItem, type SftpLook } from '../observation';

const nothing = { items: [], problem: null, notChecked: null };
const unknown = (problem: string) => ({ ...nothing, problem });
/** What was found before is not proved wrong by it. */
const notChecked = (reason: string) => ({ ...nothing, notChecked: reason, cannotTell: () => true });

/** Runs a judge only on SFTP storage that Fleet has looked at. */
const ofStorage =
  (judge: (look: SftpLook, now: Date) => ReturnType<Judge>): Judge =>
  ({ sftp, now }) =>
    sftp && judge(sftp, now);

const isProblem = ({ loginProblem }: SftpLook, kind: SftpProblem['kind']) => loginProblem?.kind === kind;

/** Why nothing could be read after the login, or null. */
const findBlock = (look: SftpLook): string | null =>
  isProblem(look, 'refused') || isProblem(look, 'host_key_changed')
    ? 'Fleet does not log in to the storage until you choose "Test again" on its Storage tab'
    : look.problem;

const finding = (id: string, value: string, severity: ObservedItem['severity'], meaning: string) => ({
  ...nothing,
  items: [{ id, value, expected: null, severity, meaning }],
});

export const sftpJudges: Readonly<Record<(typeof sftpCheckKeys)[number], Judge>> = {
  sftp_host_key: ofStorage((look) => {
    if (isProblem(look, 'unreachable')) return unknown(look.loginProblem?.text ?? '');
    if (!isProblem(look, 'host_key_changed')) return nothing;
    return finding(
      'sftp_host_key',
      'The storage shows another fingerprint than the one that you confirmed',
      'critical',
      'Fleet stopped before the login and sent neither the password nor the key. Ask the provider whether the server was replaced. If not, someone may be intercepting the connection between Fleet and the storage. Your backups may not arrive there either.',
    );
  }),
  sftp_login: ofStorage((look) => {
    if (isProblem(look, 'unreachable')) return unknown(look.loginProblem?.text ?? '');
    if (isProblem(look, 'host_key_changed')) {
      return unknown('Fleet did not log in, because the fingerprint is different');
    }
    if (isProblem(look, 'refused')) {
      return finding(
        'sftp_login',
        'The storage refused the login',
        'critical',
        `${look.loginProblem?.text}. Fleet does not try again automatically, because a provider can lock an account after too many refused logins. Check the login at the provider, and choose "Test again" on the Storage tab.`,
      );
    }
    if (isProblem(look, 'folder')) {
      return finding(
        'sftp_login',
        'The login works, but the storage cannot be read',
        'critical',
        `${look.loginProblem?.text}.`,
      );
    }
    return nothing;
  }),
  sftp_space: ofStorage((look) => {
    const block = findBlock(look);
    if (block) return unknown(block);
    const { space, capacityGb, fullPercent } = look;
    if (capacityGb === null) {
      return notChecked('The server does not report how large the storage is. Enter its size on the Storage tab');
    }
    if (!space) return notChecked('Fleet has not added up the files yet');
    const { percent, freeBytes } = describeSftpSpace(space, capacityGb);
    if (percent !== null && percent >= fullPercent) {
      return finding(
        'sftp_space',
        `${fullPercent}% or more of the storage is full`,
        'warning',
        `${space.isComplete ? '' : 'At least '}${formatBytes(space.usedBytes)} are used, and ${formatBytes(freeBytes ?? 0)} ${space.isComplete ? 'are free' : 'or less are free'}. A backup fails when it no longer fits.`,
      );
    }
    return space.isComplete
      ? nothing
      : notChecked('Fleet could not add up all files, so more space may be used than it knows');
  }),
  sftp_folders: ofStorage((look, now) => {
    const block = findBlock(look);
    if (block) return unknown(block);
    if (look.folders.length === 0) {
      return { ...nothing, notChecked: 'No watched folders. Choose them on the Storage tab' };
    }
    const problems = look.folders.flatMap((folder) => {
      const problem = findFolderProblem(look.folderProblems, folder.path);
      return problem ? [`${describeFolder(folder)} ${problem}`] : [];
    });
    const late = look.folders.filter(
      (folder) => !findFolderProblem(look.folderProblems, folder.path) && isFolderLate(folder, now),
    );
    return {
      items: late.map((folder) => ({
        id: makeId('sftp_folder', folder.path),
        value: `No new files in ${describeFolder(folder)}`,
        expected: null,
        severity: 'warning' as const,
        meaning: `You expect one: ${describeExpectation(folder.expectedEverySeconds).toLowerCase()}. ${
          folder.lastChangeAt
            ? `The newest is from ${formatMoment(new Date(folder.lastChangeAt))}`
            : 'There is none, or the folder is gone'
        }.${
          look.foldersWithClosedParts.includes(folder.path)
            ? ' Fleet has no permission to open some folders inside, so new files there are not counted.'
            : ''
        } Check the program that creates the backup.`,
      })),
      problem: problems.length > 0 ? problems.join('. ') : null,
      notChecked: null,
    };
  }),
};
