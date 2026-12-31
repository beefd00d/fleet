import { z } from 'zod';
import type { Reader } from '../database/connection';
import { readSection } from './readSection';

const systemSchema = z.object({ kernel: z.string() });

/** The kernel that ran when the machine was last looked at. It is only in the system details. */
export const readKernel = (database: Reader, machineId: string): string | null =>
  readSection(database, machineId, 'system', systemSchema)?.data.kernel ?? null;
