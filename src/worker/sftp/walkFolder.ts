import { SftpError, isOwnFolder, type SftpClient, type SftpEntry } from './sftpClient';

export const mostEntries = 200_000;
/** Names can be long. Less than a session may have, so that what was found until then is saved. */
export const mostWalkBytes = 48 * 1024 * 1024;
/** Of folders that were seen and not yet opened. They are all that is kept of what the server sent. */
const mostWaitingFolders = 20_000;
const mostWaitingBytes = 4 * 1024 * 1024;
const longestPathBytes = 4096;
/** A clock that is a little ahead is no fault. A file from next year would hide for a year that nothing new comes. */
const acceptedFutureMilliseconds = 24 * 3_600_000;

/** A restic repository keeps one file for each backup in `snapshots`. The others can change without a new backup. */
const resticParts = ['snapshots', 'data', 'keys', 'index', 'config'];
const resticBackups = 'snapshots';

export interface FolderSummary {
  /** Of the files, because a folder also gets a new time when something is deleted. Null without a file. */
  newestChange: Date | null;
  bytes: number;
  /** False when there is more than Fleet looked at. */
  isComplete: boolean;
  /** There is a folder inside that Fleet may not open. */
  hasClosedParts: boolean;
  /** The server did not say how large a file is, or said what no file can be. */
  hasUnknownSizes: boolean;
}

const timeOf = ({ changedAt }: SftpEntry) => changedAt?.getTime() ?? 0;

/** As text with one character for each byte, because a small buffer can keep a large one in memory. */
interface WaitingFolder {
  path: string;
  name: string;
  changedAt: number;
}

interface WalkLimits {
  until: number;
  entryLimit?: number;
  byteLimit?: number;
}

/**
 * Looks at everything in a folder, the folders that changed last first. Links are not followed, because they can lead in circles or to the
 * files of others. `until` and the limits keep a server with endless folders from holding the worker or filling its memory.
 */
export async function summarizeFolder(
  client: SftpClient,
  start: Buffer,
  {
    until,
    now,
    entryLimit = mostEntries,
    byteLimit = mostWalkBytes,
    onlyBackups = false,
  }: WalkLimits & { now: Date; onlyBackups?: boolean },
): Promise<FolderSummary> {
  const latest = now.getTime() + acceptedFutureMilliseconds;
  const lastByte = client.receivedBytes + byteLimit;
  const lastEntry = client.receivedEntries + entryLimit;
  const waiting = [start.toString('latin1')];
  let waitingBytes = 0;
  let newest = 0;
  let bytes = 0;
  let isComplete = true;
  let hasClosedParts = false;
  let hasUnknownSizes = false;
  const isOverLimit = () => client.receivedEntries > lastEntry || client.receivedBytes > lastByte || Date.now() > until;
  for (let folder = waiting.pop(), isFirst = true; folder !== undefined; folder = waiting.pop(), isFirst = false) {
    if (!isFirst) waitingBytes -= folder.length;
    const files = { newest: 0, bytes: 0, hasUnknownSizes: false };
    const inside: WaitingFolder[] = [];
    let insideBytes = 0;
    const partsOfRestic = new Set<string>();
    try {
      for await (const part of client.list(Buffer.from(folder, 'latin1'))) {
        for (const entry of part) {
          const name = entry.name.toString('latin1');
          if (isFirst && onlyBackups && resticParts.includes(name)) partsOfRestic.add(name);
          if (entry.kind === 'file') {
            files.bytes += entry.sizeBytes ?? 0;
            files.hasUnknownSizes ||= entry.sizeBytes === null;
            const changedAt = timeOf(entry);
            if (changedAt <= latest) files.newest = Math.max(files.newest, Math.min(changedAt, now.getTime()));
          } else if (entry.kind === 'folder' && !isOwnFolder(entry)) {
            const path = `${folder}/${name}`;
            if (
              path.length > longestPathBytes ||
              waiting.length + inside.length >= mostWaitingFolders ||
              waitingBytes + insideBytes + path.length > mostWaitingBytes
            ) {
              isComplete = false;
            } else {
              inside.push({ path, name, changedAt: timeOf(entry) });
              insideBytes += path.length;
            }
          }
        }
        if (isOverLimit()) break;
      }
    } catch (error) {
      const isAboutFolder = error instanceof SftpError && ['missing', 'forbidden', 'failed'].includes(error.kind);
      if (!isAboutFolder || isFirst) throw error;
      // Something that was deleted meanwhile is no gap.
      if (error.kind !== 'missing') hasClosedParts = true;
      continue;
    }
    const isRestic = partsOfRestic.size === resticParts.length;
    if (!isRestic) {
      newest = Math.max(newest, files.newest);
      bytes += files.bytes;
      hasUnknownSizes ||= files.hasUnknownSizes;
    }
    if (isOverLimit()) return summary(false);
    for (const { path } of inside
      .filter(({ name }) => !isRestic || name === resticBackups)
      .sort((first, second) => first.changedAt - second.changedAt)) {
      waiting.push(path);
      waitingBytes += path.length;
    }
  }
  return summary(isComplete);

  function summary(isWhole: boolean): FolderSummary {
    const newestChange = newest === 0 ? null : new Date(newest);
    return { newestChange, bytes, isComplete: isWhole, hasClosedParts, hasUnknownSizes };
  }
}
