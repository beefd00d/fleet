import type { MachineTask } from '../tasks/task';
import { readHardware } from './readHardware';

/** What every disk, array and pool says about itself. */
export const checkHardware: MachineTask = (reading) =>
  readHardware(reading, 'health', ['hardware_disks', 'hardware_disk_tests', 'hardware_raid', 'hardware_scrubs']);
