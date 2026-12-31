import { z } from 'zod';
import supportFile from '../../../data/os-support.json' with { type: 'json' };
import { readAuditCheck, type Audit, type SystemSupport } from '../../shared';

const millisecondsPerDay = 86_400_000;
/** The page and the check warn from this many days before the end on. */
const endsSoonDays = 90;
/** A date can move, and a new release is missing in an old file. */
const oldestCheckDays = 183;

const systemIdSchema = z.enum(['ubuntu', 'debian', 'proxmox']);
const supportListSchema = z.object({
  /** When somebody compared all dates with their sources. */
  checkedOn: z.iso.date(),
  sources: z.record(systemIdSchema, z.url()),
  systems: z.array(
    z.object({
      id: systemIdSchema,
      version: z.string(),
      name: z.string(),
      /** The last day with free security updates. For Debian that is the end of LTS. Null when nobody has said it yet. */
      supportEnds: z.iso.date().nullable(),
    }),
  ),
});
export type SupportList = z.infer<typeof supportListSchema>;

export const supportList: SupportList = supportListSchema.parse(supportFile);

/** As in the list. A Proxmox node is supported by Proxmox, not as the Debian that it is made of. */
export function identifySystem(audit: Audit): { id: string | null; versionId: string | null } {
  const node = readAuditCheck(audit, 'proxmox.node');
  if (node.status === 'known') return { id: 'proxmox', versionId: node.value.version.split('.')[0] ?? null };
  const system = readAuditCheck(audit, 'system.operating_system');
  return system.status === 'known'
    ? { id: system.value.id, versionId: system.value.version_id }
    : { id: null, versionId: null };
}

/** Null when the list does not have the system. */
export function findSystem(audit: Audit, { systems, sources }: SupportList = supportList) {
  const { id, versionId } = identifySystem(audit);
  const found = systems.find((entry) => entry.id === id && entry.version === versionId);
  return found ? { ...found, source: sources[found.id] } : null;
}

const daysAfter = (date: string, days: number) => new Date(Date.parse(date) + days * millisecondsPerDay);

/** The day itself still counts as supported. */
export function judgeSupport(supportEnds: string | null, now = new Date()): SystemSupport['state'] {
  if (supportEnds === null) return 'unknown';
  if (now >= daysAfter(supportEnds, 1)) return 'ended';
  return now >= daysAfter(supportEnds, -endsSoonDays) ? 'ends_soon' : 'supported';
}

export const isListOutdated = ({ checkedOn }: SupportList = supportList, now = new Date()): boolean =>
  now > daysAfter(checkedOn, oldestCheckDays);
