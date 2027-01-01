import { SftpError, isOwnFolder, type SftpClient, type SftpEntry } from './sftpClient';

export const mostEntries = 200_000;
/** Of folders that were seen and not yet opened. */
const mostWaitingFolders = 20_000;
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

export const joinPath = (folder: Buffer, name: Buffer) => Buffer.concat([folder, Buffer.from('/'), name]);

const timeOf = ({ changedAt }: SftpEntry) => changedAt?.getTime() ?? 0;

/**
 * Looks at everything in a folder, the folders that changed last first. Links are not followed, because they can lead in circles or to the
 * files of others. `until` and the limits keep a server with endless folders from holding the worker.
 */
export async function summarizeFolder(
  client: SftpClient,
  start: Buffer,
  {
    until,
    now,
    entryLimit = mostEntries,
    onlyBackups = false,
  }: { until: number; now: Date; entryLimit?: number; onlyBackups?: boolean },
): Promise<FolderSummary> {
  const latest = now.getTime() + acceptedFutureMilliseconds;
  const waiting = [start];
  let newest = 0;
  let bytes = 0;
  let entries = 0;
  let isComplete = true;
  let hasClosedParts = false;
  let hasUnknownSizes = false;
  for (let folder = waiting.pop(), isFirst = true; folder; folder = waiting.pop(), isFirst = false) {
    const files: SftpEntry[] = [];
    const folders: SftpEntry[] = [];
    try {
      for await (const part of client.list(folder)) {
        entries += part.length;
        for (const entry of part) {
          if (entry.kind === 'file') files.push(entry);
          else if (entry.kind === 'folder' && !isOwnFolder(entry)) folders.push(entry);
        }
        if (entries > entryLimit || Date.now() > until) {
          isComplete = false;
          break;
        }
      }
    } catch (error) {
      const isAboutFolder = error instanceof SftpError && ['missing', 'forbidden', 'failed'].includes(error.kind);
      if (!isAboutFolder || isFirst) throw error;
      // Something that was deleted meanwhile is no gap.
      if (error.kind !== 'missing') hasClosedParts = true;
      continue;
    }
    const isRestic = isFirst && onlyBackups && isResticRepository([...files, ...folders]);
    for (const file of isRestic ? [] : files) {
      bytes += file.sizeBytes ?? 0;
      hasUnknownSizes ||= file.sizeBytes === null;
      const changedAt = timeOf(file);
      if (changedAt <= latest) newest = Math.max(newest, Math.min(changedAt, now.getTime()));
    }
    if (entries > entryLimit || Date.now() > until) return summary(false);
    const inside = isRestic ? folders.filter(({ name }) => name.toString() === resticBackups) : folders;
    for (const { name } of inside.sort((first, second) => timeOf(first) - timeOf(second))) {
      const path = joinPath(folder, name);
      if (path.length > longestPathBytes || waiting.length >= mostWaitingFolders) isComplete = false;
      else waiting.push(path);
    }
  }
  return summary(isComplete);

  function summary(isWhole: boolean): FolderSummary {
    const newestChange = newest === 0 ? null : new Date(newest);
    return { newestChange, bytes, isComplete: isWhole, hasClosedParts, hasUnknownSizes };
  }
}

const isResticRepository = (entries: SftpEntry[]) => {
  const names = new Set(entries.map(({ name }) => name.toString('latin1')));
  return resticParts.every((part) => names.has(part));
};
