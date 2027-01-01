import { z } from 'zod';
import { machineTabs, type MachineTab } from '../../shared';

/** The open tab is in the address of the page, so that a link can point to it and a reload stays there. */
export const machineTabSearchSchema = z.object({ tab: z.enum(machineTabs).optional().catch(undefined) });

export const isMachineTab = (key: string): key is MachineTab => (machineTabs as readonly string[]).includes(key);
