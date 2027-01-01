import { listPortsInUse } from '../../server/checks/judges/exposure';
import type { Subject } from '../../server/checks/observation';
import { describeError } from '../../server/log';
import { parseAudit, type Audit } from '../../shared';
import type { machine } from '../../server/database/schema';
import type { JobContext } from '../jobContext';
import { runAudit } from '../setUpMachine/detectMachine';
import { openWayIn } from '../setUpMachine/login';
import { lookFromOutside } from './lookFromOutside';

/**
 * Reads the machine at the end of its first setup, for the expected state. A failure does not cost the setup: the lists are then "not
 * reviewed" until the owner looks at them.
 */
export async function readNewMachine(
  context: JobContext,
  target: typeof machine.$inferSelect,
): Promise<{ audit: Audit; outside: Subject['outside']; now: Date } | null> {
  const { database, settings, signal, log } = context;
  try {
    const audit = parseAudit(await runAudit(context, openWayIn(context)));
    if (!audit) throw new Error('fleet-audit returned data in an unknown format');
    const reading = { database, settings, signal, machineId: target.id };
    return { audit, outside: await lookFromOutside(reading, target, listPortsInUse(audit)), now: new Date() };
  } catch (error) {
    signal.throwIfAborted();
    log(`The expected state could not be saved: ${describeError(error)}`);
    log('The Checks page asks you to review the users, keys and ports of this machine');
    return null;
  }
}
