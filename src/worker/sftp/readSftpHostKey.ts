import { isNotBuilt } from '../notBuilt';

/** A stand-in until the job is built. */
export const readSftpHostKey = { steps: { read_sftp_host_key: isNotBuilt } };
