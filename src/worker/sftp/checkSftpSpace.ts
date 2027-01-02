import { bytesPerGigabyte, type SftpSpace } from '../../shared';
import type { SftpEndpoint } from '../../server/sftp/sftpSnapshot';
import type { MachineTask } from '../tasks/task';
import { asTaskOutcome, lookAtStorage, type StorageFinding } from './lookAtStorage';
import type { SftpClient } from './sftpClient';
import { summarizeFolder } from './walkFolder';

const limitMilliseconds = 6 * 60_000;
/** Less than the limit, so that what was added up until then is saved. */
const walkMilliseconds = 5 * 60_000;

/** Asks the server how full it is. One that does not say it is added up file by file, which only makes sense once the owner entered its size. */
const spaceLook = {
  limitMilliseconds,
  checks: ['sftp_space'] as const,
  work: async (client: SftpClient, { basePath, capacityGb, capacitySource }: SftpEndpoint) => {
    const base = Buffer.from(basePath);
    const readAt = new Date().toISOString();
    const answer = await client.readSpace(base);
    if (answer) {
      const { usedBytes, freeBytes, totalBytes } = answer;
      const space: SftpSpace = { readAt, usedBytes, freeBytes, totalBytes, isComplete: true };
      const size = Math.max(1, Math.round((usedBytes + freeBytes) / bytesPerGigabyte));
      return (): StorageFinding => ({
        endpoint: { capacityGb: size, capacitySource: 'detected' },
        snapshot: { space, spaceReadAt: readAt },
      });
    }
    // It said so before, and the size that the owner entered is for a server that never does.
    if (client.offersSpace && capacitySource === 'detected') {
      return (): StorageFinding => ({ problem: 'The server did not report how full the storage is this time' });
    }
    const hasEnteredSize = capacityGb !== null && capacitySource === 'entered';
    const added = hasEnteredSize
      ? await summarizeFolder(client, base, { until: Date.now() + walkMilliseconds, now: new Date() })
      : null;
    const space: SftpSpace | null = added && {
      readAt,
      usedBytes: added.bytes,
      freeBytes: null,
      totalBytes: null,
      isComplete: added.isComplete && !added.hasClosedParts && !added.hasUnknownSizes,
    };
    return (current: SftpEndpoint): StorageFinding => ({
      // It said its size before and does not any more.
      ...(current.capacitySource === 'detected' && { endpoint: { capacityGb: null, capacitySource: null } }),
      snapshot: { space, spaceReadAt: readAt },
    });
  },
};

export const checkSftpSpace: MachineTask = async (reading) => asTaskOutcome(await lookAtStorage(reading, spaceLook));
