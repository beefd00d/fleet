import type { SftpEndpoint } from './sftpSnapshot';

/** Why Fleet must not log in by itself now, or null. Only the owner gets past it, with a new login or **Test again**. */
export function findSftpStop(endpoint: Pick<SftpEndpoint, 'status' | 'hostKey'> | undefined): string | null {
  if (!endpoint) return 'Fleet has no login for it';
  const { status, hostKey } = endpoint;
  if (status === 'refused') return 'It refused the login. Fleet does not try again until you choose "Test again"';
  if (status === 'host_key_changed') {
    return 'Its fingerprint changed. Fleet does not log in until you have compared it and choose "Test again"';
  }
  return hostKey === null || status === 'untested' ? 'Its login has not been tested yet' : null;
}
