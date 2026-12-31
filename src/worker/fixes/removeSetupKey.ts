import { fleetKey } from '../../server/database/schema';
import { describeError } from '../../server/log';
import { readMainRoleCode } from '../../server/machines/mainRole';
import { isTailscaleSsh, listAccess, setAccessStatus } from '../../server/ssh/access';
import { isProxmoxNode, parseAudit, readAuditCheck, type AccessToRemove } from '../../shared';
import type { JobContext } from '../jobContext';
import { saveFinding } from '../saveFinding';
import { runAudit } from '../setUpMachine/detectMachine';
import { openWayIn } from '../setUpMachine/login';
import { makeChange, proveBeforeChange } from './applyChange';

type KeyToRemove = Extract<AccessToRemove, { kind: 'key' }>;

/**
 * Takes Fleet's key away from the user of the first login, now that the admin user gets in. A failure does not cost the setup: the check
 * of the machine then reports the key, with **Fix it**. Returns why the key can still be there, or null.
 */
export async function removeSetupKey(context: JobContext): Promise<string | null> {
  const { database, settings, job, signal, log } = context;
  const adminUser = settings.FLEET_ADMIN_USER;
  // The role is not for a node, whose cluster also uses the file of root.
  if (!job.machineId || isProxmoxNode(readMainRoleCode(database, job.machineId))) return null;
  try {
    const wayIn = openWayIn(context);
    if (!adminUser || wayIn.access.username !== adminUser) return null;
    const keys = findSetupKeys(await runAudit(context, wayIn), {
      adminUser,
      fingerprints: new Set(
        database
          .select()
          .from(fleetKey)
          .all()
          .map(({ fingerprint }) => fingerprint),
      ),
    });
    if (keys.length === 0) return null;
    await proveBeforeChange(context, wayIn);
    for (const access of keys) {
      log(`Taking Fleet's key for the setup out of ${JSON.stringify(access.path)}`);
      await makeChange(context, wayIn, { type: 'remove_access', access });
      // Kept, so that the page still offers to turn off the user.
      const ways = listAccess(database, wayIn.access.machineId).filter(
        (way) => way.username === access.user && !isTailscaleSsh(database, way),
      );
      await saveFinding(context, (transaction) =>
        ways.forEach(({ id }) => setAccessStatus(transaction, id, 'refused')),
      );
    }
    return null;
  } catch (error) {
    signal.throwIfAborted();
    const problem = `Fleet's key for the setup may still be there: ${describeError(error)}`;
    log(problem);
    return problem;
  }
}

function findSetupKeys(
  answer: unknown,
  { adminUser, fingerprints }: { adminUser: string; fingerprints: ReadonlySet<string> },
): KeyToRemove[] {
  const audit = parseAudit(answer);
  const files = audit && readAuditCheck(audit, 'ssh.authorized_keys');
  if (!files || !('value' in files)) return [];
  return files.value.flatMap(({ user, path, keys }) => {
    const found = keys.map(({ fingerprint }) => fingerprint).filter((one) => fingerprints.has(one));
    return user === adminUser || found.length === 0 ? [] : [{ kind: 'key', user, path, fingerprints: found }];
  });
}
