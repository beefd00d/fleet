import type { sftpCheckKeys } from '../../../shared';
import type { Judge } from '../observation';
import { isNotJudged } from './notBuilt';

export const sftpJudges: Readonly<Record<(typeof sftpCheckKeys)[number], Judge>> = {
  sftp_host_key: isNotJudged,
  sftp_login: isNotJudged,
  sftp_space: isNotJudged,
  sftp_folders: isNotJudged,
};
