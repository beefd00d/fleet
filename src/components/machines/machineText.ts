import type { MachineSummary } from '../../server/machines/listMachines';

export const unknownText = 'Unknown';
const unnamedText = 'No name yet';
const megabytesPerGigabyte = 1024;

export const machineTitle = ({ name }: { name: string | null }) => name ?? unnamedText;

type Specs = Pick<MachineSummary, 'threads' | 'ramMb' | 'diskTotalGb'>;

// Null means unknown and is never shown as 0.
export const threadsText = ({ threads }: Pick<Specs, 'threads'>) => (threads === null ? unknownText : String(threads));

export const memoryText = ({ ramMb }: Pick<Specs, 'ramMb'>) =>
  ramMb === null ? unknownText : `${(ramMb / megabytesPerGigabyte).toFixed(1)} GB`;

export const diskText = ({ diskTotalGb }: Pick<Specs, 'diskTotalGb'>) =>
  diskTotalGb === null ? unknownText : `${diskTotalGb} GB`;
