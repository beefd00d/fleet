import type { Disk } from './documents';
import { diskTypeLabels } from './labels';

const megabytesPerGigabyte = 1024;

export const formatMemory = (megabytes: number) => `${(megabytes / megabytesPerGigabyte).toFixed(1)} GB`;

/** Such as `sda 1863 GB HDD, part of md0 (raid1)`. */
export const formatDisk = ({ device, sizeGb, type, raidMembership }: Disk) =>
  [
    `${device}${sizeGb === null ? '' : ` ${sizeGb} GB`} ${diskTypeLabels[type]}`,
    ...(raidMembership ? [`part of ${raidMembership}`] : []),
  ].join(', ');
