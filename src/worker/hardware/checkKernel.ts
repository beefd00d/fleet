import type { MachineTask } from '../tasks/task';
import { readHardware } from './readHardware';

/** What can change within an hour: read-only disks, and what the kernel reports and counts. */
export const checkKernel: MachineTask = (reading) =>
  readHardware(reading, 'kernel', [
    'hardware_read_only',
    'hardware_disk_errors',
    'hardware_filesystems',
    'hardware_memory',
    'hardware_temperature',
    'hardware_crashes',
  ]);
