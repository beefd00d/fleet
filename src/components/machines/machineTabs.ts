import { z } from 'zod';

const machineTabs = [
  'overview',
  'services',
  'errors',
  'truenas',
  'checks',
  'firewall',
  'updates',
  'system',
  'hardware',
  'storage',
  'uptime',
  'benchmarks',
  'usage',
  'costs',
  'addresses',
  'disks',
  'guests',
  'schedules',
  'jobs',
  'events',
] as const;
const machineTabSchema = z.enum(machineTabs);
export type MachineTab = z.infer<typeof machineTabSchema>;

/** The open tab is in the address of the page, so that a link can point to it and a reload stays there. */
export const machineTabSearchSchema = z.object({ tab: machineTabSchema.optional().catch(undefined) });

export const isMachineTab = (key: string): key is MachineTab => (machineTabs as readonly string[]).includes(key);
