import { z } from 'zod';
import { dnsAddressModeSchema, idSchema, reachKindSchema } from '../../shared';
import type { dnsRecord } from '../database/schema';

export const recordTtlSeconds = 600;

/** What Fleet knows about a record and no DNS provider does. */
const recordLinkSchema = z.object({
  machineId: idSchema.nullable(),
  addressMode: dnsAddressModeSchema.nullable(),
  machineAddressId: idSchema.nullable(),
  reach: reachKindSchema.nullable(),
  runsOnMachineId: idSchema.nullable(),
  groupId: z.string().nullable(),
  purpose: z.string().nullable(),
});
export type RecordLink = z.infer<typeof recordLinkSchema>;

/** A record as `dns_change` keeps it, and as a job is told to make it. */
export const savedRecordSchema = z.object({
  type: z.string(),
  name: z.string(),
  content: z.string(),
  ttl: z.number().int().default(recordTtlSeconds),
  prio: z.number().int().nullable().default(null),
  /** Null in the history of Fleet 0.1, which had only the three values. */
  link: recordLinkSchema.nullable().default(null),
});
export type SavedRecord = z.infer<typeof savedRecordSchema>;

export const noLink: RecordLink = {
  machineId: null,
  addressMode: null,
  machineAddressId: null,
  reach: null,
  runsOnMachineId: null,
  groupId: null,
  purpose: null,
};

export const savedRecordOf = (row: typeof dnsRecord.$inferSelect): SavedRecord => {
  const { type, name, content, ttl, prio } = row;
  const { machineId, addressMode, machineAddressId, reach, runsOnMachineId, groupId, purpose } = row;
  const link = { machineId, addressMode, machineAddressId, reach, runsOnMachineId, groupId, purpose };
  return { type, name, content, ttl, prio, link };
};

/** The same as columns of `dns_record`. */
export const columnsOf = ({ link, ...values }: SavedRecord) => ({ ...values, ...link });
