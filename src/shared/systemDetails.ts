import { z } from 'zod';
import { calendarDateSchema, idSchema } from './formats';
import { systemSectionSchema, type SystemSection } from './values';

export const systemSectionTitles: Record<SystemSection, string> = {
  system: 'System',
  hardware: 'Hardware',
  disks: 'Disks',
  filesystems: 'Filesystems',
  network: 'Network',
  firewall: 'Firewall',
  open_ports: 'Open ports',
  accounts: 'Accounts',
  software: 'Software',
  services_and_schedules: 'Services and schedules',
  containers: 'Containers',
};

/** Without `day`, as it is now. Otherwise as it was at the end of that day. */
export const readSystemSectionSchema = z.object({
  machineId: idSchema,
  section: systemSectionSchema,
  day: calendarDateSchema.optional(),
});

/** From the beginning of the first day to the end of the last one. */
export const readSystemChangesSchema = z
  .object({ machineId: idSchema, from: calendarDateSchema.optional(), to: calendarDateSchema.optional() })
  .refine(({ from, to }) => !from || !to || from <= to, 'The first day must not be after the last day');

const longestSearch = 200;
export const shortestSystemSearch = 2;
export const searchSystemDetailsSchema = z.object({
  text: z.string().trim().min(shortestSystemSearch).max(longestSearch),
});
