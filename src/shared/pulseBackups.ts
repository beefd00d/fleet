import { z } from 'zod';

/** What `fleet-pulse-backup` on the machine says. Only a machine with Pulse has it. */
export const pulseBackupReportSchema = z.object({
  /** Set while a backup is made. */
  runningSince: z.iso.datetime().nullable(),
  last: z
    .object({
      action: z.enum(['backup', 'restore']),
      result: z.enum(['succeeded', 'skipped', 'failed']),
      message: z.string(),
      at: z.iso.datetime(),
    })
    .nullable(),
  backups: z.array(
    z.object({ name: z.string(), reason: z.string(), createdAt: z.iso.datetime(), sizeBytes: z.number() }),
  ),
});

/** Exactly what the machine accepts: see `take_request` in `bootstrap/roles/tailnet_services/files/fleet-pulse-backup`. */
export type PulseBackupReason = 'scheduled' | 'manual';
