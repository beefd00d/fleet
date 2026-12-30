import type { MachineSummary } from '../../server/machines/listMachines';

export const unknownText = 'Unknown';
const unnamedText = 'No name yet';
const megabytesPerGigabyte = 1024;

export const machineTitle = (machine: MachineSummary) => machine.name ?? unnamedText;

// Null means unknown and is never shown as 0.
export const threadsText = ({ threads }: MachineSummary) => (threads === null ? unknownText : String(threads));

export const memoryText = ({ ramMb }: MachineSummary) =>
  ramMb === null ? unknownText : `${(ramMb / megabytesPerGigabyte).toFixed(1)} GB`;

export const diskText = ({ diskTotalGb }: MachineSummary) => (diskTotalGb === null ? unknownText : `${diskTotalGb} GB`);
