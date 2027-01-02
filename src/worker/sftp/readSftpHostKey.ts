import { lookup } from 'node:dns/promises';
import { readSftpEndpoint, readSftpSnapshot, saveSftpSnapshot } from '../../server/sftp/sftpSnapshot';
import { fingerprintOf } from '../../server/ssh/fingerprint';
import { StepFailure, succeeded, type Step } from '../jobContext';
import { scanHostKeys } from '../readHostKey';
import { saveFinding } from '../saveFinding';
import { probePort } from '../ssh';

/** Asks the SSH server of the storage for its key, without a login, and saves it for the owner to compare. */
const readKey: Step = async (context) => {
  const { database, job, signal, log } = context;
  const { machineId } = job;
  const endpoint = machineId ? readSftpEndpoint(database, machineId) : undefined;
  const before = machineId ? readSftpSnapshot(database, machineId) : null;
  if (!machineId || !endpoint || !before) throw new StepFailure('Fleet no longer has a login for this storage');
  const { host, port } = endpoint;
  const found = await lookup(host, { all: true }).catch(() => []);
  // Most places where Fleet runs have IPv4, and not all have IPv6.
  const address = (found.find(({ family }) => family === 4) ?? found[0])?.address;
  if (!address) throw new StepFailure(`The name ${host} has no address in DNS`);
  const answer = await probePort(address, port, signal);
  if (answer !== 'open') {
    throw new StepFailure(
      `Port ${port} of ${host} ${answer === 'refused' ? 'refused the connection' : 'does not respond'}. Check the host ` +
        'and the port at the provider, and that SFTP is turned on there',
      answer === 'refused' ? 'connection_refused' : 'no_answer',
    );
  }
  const hostKey = await scanHostKeys(context, { host: address, port });
  if (!hostKey) throw new StepFailure(`Port ${port} of ${host} responds, but not like an SSH server`);
  log(`The fingerprint is ${fingerprintOf(hostKey)}`);
  await saveFinding(context, (transaction) => {
    const snapshot = readSftpSnapshot(transaction, machineId);
    if (snapshot?.mark !== before.mark) throw new StepFailure('The login was changed in the meantime');
    saveSftpSnapshot(transaction, machineId, { ...snapshot, shownHostKey: hostKey, address });
  });
  return succeeded;
};

export const readSftpHostKey = { steps: { read_sftp_host_key: readKey } };
