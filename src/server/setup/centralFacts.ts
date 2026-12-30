import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../database/connection';
import { machine } from '../database/schema';
import { applyDetection } from '../detection/applyDetection';
import { describeAudit, type Detection } from '../detection/describeAudit';
import { describeError, writeLog } from '../log';

const auditFile = 'latest.json';
// fleet-audit runs every hour. After two missed runs its answer may no longer be true.
const oldestAuditMilliseconds = 3 * 60 * 60 * 1000;
// A clock that was corrected leaves a file that would never become too old.
const longestAheadMilliseconds = 5 * 60 * 1000;

const datedSchema = z.object({ generated_at: z.iso.datetime() });

/** The last output of fleet-audit on the machine that Fleet runs on. Throws when there is none that can be used. */
function readCentralAudit(directory: string, now: number) {
  const audit: unknown = JSON.parse(readFileSync(join(directory, auditFile), 'utf8'));
  const seenAt = new Date(datedSchema.parse(audit).generated_at);
  if (now - seenAt.getTime() > oldestAuditMilliseconds) {
    throw new Error(`The last run of fleet-audit is too old to use: ${seenAt.toISOString()}`);
  }
  if (seenAt.getTime() - now > longestAheadMilliseconds) {
    throw new Error(`The last run of fleet-audit is in the future: ${seenAt.toISOString()}`);
  }
  return { audit, seenAt };
}

/** What fleet-audit found on this machine, or null when it has not run lately. */
export function readCentralDetection(
  directory: string | undefined,
  now = Date.now(),
): { detection: Detection; seenAt: Date } | null {
  if (!directory) return null;
  try {
    const { audit, seenAt } = readCentralAudit(directory, now);
    const detection = describeAudit(audit);
    if (detection) return { detection, seenAt };
    writeLog('warning', 'The output of fleet-audit has a form that this version of Fleet does not know');
  } catch (error) {
    // The setup works without it: the owner can add addresses on the machine's page.
    writeLog('warning', 'The output of fleet-audit could not be read', { error: describeError(error) });
  }
  return null;
}

export function logProblems({ problems }: { problems: string[] }) {
  if (problems.length > 0) writeLog('warning', 'Parts of the output of fleet-audit were not used', { problems });
}

/**
 * Brings the row of this machine up to date. False when there is nothing to do yet. Throws when fleet-audit has no answer
 * that can be used.
 */
export function refreshCentralMachine(database: Database, directory: string | undefined, now = Date.now()) {
  const central = database.select({ id: machine.id }).from(machine).where(eq(machine.isCentral, true)).get();
  if (!directory || !central) return false;
  const result = applyDetection(database, { machineId: central.id, ...readCentralAudit(directory, now) });
  if (!result.ok) throw new Error(result.problem);
  logProblems(result);
  return true;
}
