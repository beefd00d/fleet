import type { hardwareCheckKeys } from '../../../shared';
import type { Judge } from '../observation';
import { isNotJudged } from './notBuilt';

export const hardwareJudges: Readonly<Record<(typeof hardwareCheckKeys)[number], Judge>> = {
  hardware_disks: isNotJudged,
  hardware_disk_tests: isNotJudged,
  hardware_raid: isNotJudged,
  hardware_filesystems: isNotJudged,
  hardware_read_only: isNotJudged,
  hardware_disk_errors: isNotJudged,
  hardware_memory: isNotJudged,
  hardware_temperature: isNotJudged,
  hardware_crashes: isNotJudged,
  hardware_scrubs: isNotJudged,
};
