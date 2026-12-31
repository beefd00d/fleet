import { z } from 'zod';

// What Fleet sees of a home and of network devices.

export const httpsPort = 443;
export const httpPort = 80;

/** How a machine that Fleet only asks from outside answered the last time. */
export const networkSnapshotSchema = z.object({
  /** The address that was asked. After a change, what was known about the old one says nothing. */
  address: z.string(),
  /** The home, because another one can have the same address. */
  locationId: z.string().nullable(),
  /** Null while nobody knows: it has never answered, or the home gateway could not ask. */
  isUp: z.boolean().nullable(),
  /** The time of an answer to ping, or of a connection. Null when it answered only in another way. */
  responseMs: z.number().nonnegative().nullable(),
  /** The port of a page that answers, such as the settings of a router. Null without any. */
  pagePort: z.union([z.literal(httpsPort), z.literal(httpPort)]).nullable(),
  lastUpAt: z.iso.datetime().nullable(),
  /** Why nothing is known, for the owner. */
  problem: z.string().nullable(),
});
export type NetworkSnapshot = z.infer<typeof networkSnapshotSchema>;

/** Which ports answer at the public address of a home. The address itself is saved nowhere. */
export const homePortsSnapshotSchema = z.object({
  openPorts: z.array(
    z.object({
      port: z.number().int(),
      firstSeenAt: z.iso.datetime(),
      /** The owner had said nothing about this home yet, and can have opened it on purpose. */
      isFromFirstLook: z.boolean(),
    }),
  ),
  /** How many were asked. */
  askedPorts: z.number().int(),
  /** Of the last look that got to its end. */
  checkedAt: z.iso.datetime().nullable(),
  /** Why the last look did not get to its end. */
  problem: z.string().nullable(),
});
export type HomePortsSnapshot = z.infer<typeof homePortsSnapshotSchema>;
