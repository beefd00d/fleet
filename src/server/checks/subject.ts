import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { compareVersions, versionSchema, type Audit } from '../../shared';
import type { Reader } from '../database/connection';
import { checkResult, dnsRecord, domain, fleetKey, updateState, type machine } from '../database/schema';
import { findWantedAddress, readAddresses } from '../dns/recordAddresses';
import { wholeName } from '../dns/planRecords';
import { findSameMachineId } from '../detection/savedAudit';
import { readLogServers } from '../logServers/logServers';
import { readMainRoleCode } from '../machines/mainRole';
import type { WorkerSettings } from '../settings';
import { fingerprintOf } from '../ssh/fingerprint';
import type { HardwareHistory } from '../hardware/hardwareSnapshot';
import { listPublicAddresses } from '../ssh/lockdownState';
import { judgePublicSshHistory } from '../ssh/publicSshHistory';
import { judgeAutomaticSince, readAppliedAt, readWantedUpdates } from '../updatesOfMachines/automaticUpdates';
import type { HomeLook, OutsideLook, Subject } from './observation';
import { readFirewallTemplates } from './ownFirewallFiles';

export type CheckSettings = Pick<
  WorkerSettings,
  'FLEET_ADMIN_USER' | 'FLEET_ADMIN_SSH_KEYS' | 'FLEET_BOOTSTRAP_DIRECTORY'
>;

const auditProgram = 'roles/audit/files/fleet-audit';
const auditVersionLine = /^SCRIPT_VERSION = "([^"]+)"$/m;
const restoreProgram = 'roles/lockdown/files/fleet-restore-ssh';

/** Null where the roles are not beside Fleet. */
function hashRestoreProgram({ FLEET_BOOTSTRAP_DIRECTORY: directory }: CheckSettings): string | null {
  try {
    return createHash('sha256')
      .update(readFileSync(join(directory, restoreProgram)))
      .digest('hex');
  } catch {
    return null;
  }
}

/** Both versions when the program of the machine is older than the one that this Fleet installs. */
function findOldAudit(
  audit: Audit | { problem: string },
  { FLEET_BOOTSTRAP_DIRECTORY: directory }: CheckSettings,
): Subject['oldAudit'] {
  const version = 'sections' in audit ? versionSchema.safeParse(audit.script_version).data : undefined;
  if (!version) return null;
  try {
    const wanted = auditVersionLine.exec(readFileSync(join(directory, auditProgram), 'utf8'))?.[1];
    return wanted && compareVersions(version, wanted) < 0 ? { version, wanted } : null;
  } catch {
    return null;
  }
}

/** Puts together what the checks of a machine are judged from. */
export function readSubject(
  database: Reader,
  settings: CheckSettings,
  found: {
    machine: typeof machine.$inferSelect;
    audit: Audit | { problem: string };
    outside: OutsideLook;
    homeLook?: HomeLook;
    trueNas?: NonNullable<Subject['trueNas']>;
    isOnlyFromOutside?: boolean;
    slowResults?: Subject['slowResults'];
    logs?: NonNullable<Subject['logs']>;
    now: Date;
    hardware?: HardwareHistory;
  },
): Subject {
  const { id } = found.machine;
  const roleCode = readMainRoleCode(database, id);
  const addresses = readAddresses(database);
  const checked = new Set(
    database
      .select({ key: checkResult.checkKey })
      .from(checkResult)
      .where(eq(checkResult.machineId, id))
      .all()
      .map(({ key }) => key),
  );
  return {
    homeLook: null,
    hardware: null,
    sftp: null,
    slowResults: null,
    logs: null,
    ...found,
    roleCode,
    publicSsh: judgePublicSshHistory(database, id, { audit: found.audit, roleCode }),
    oldAudit: findOldAudit(found.audit, settings),
    missedByOldAudit: new Set(),
    adminUser: settings.FLEET_ADMIN_USER,
    fleetFingerprints: new Set(
      database
        .select({ fingerprint: fleetKey.fingerprint })
        .from(fleetKey)
        .all()
        .map(({ fingerprint }) => fingerprint),
    ),
    adminFingerprints: new Set(settings.FLEET_ADMIN_SSH_KEYS.map(fingerprintOf)),
    restoreProgramHash: hashRestoreProgram(settings),
    firewallTemplates: readFirewallTemplates(settings.FLEET_BOOTSTRAP_DIRECTORY),
    automaticUpdatesSince: judgeAutomaticSince(found.machine, roleCode, {
      isOn: readWantedUpdates(database, found.machine.id).isOn,
      appliedAt: readAppliedAt(database, found.machine.id),
    }),
    updates: database.select().from(updateState).where(eq(updateState.machineId, id)).get(),
    records: database
      .select({ record: dnsRecord, domainName: domain.name })
      .from(dnsRecord)
      .innerJoin(domain, eq(dnsRecord.domainId, domain.id))
      .where(eq(dnsRecord.machineId, id))
      .all()
      .filter(({ record }) => record.owner === 'fleet')
      .map(({ record, domainName }) => ({
        record,
        name: wholeName(domainName, record),
        address: findWantedAddress(addresses, record),
      })),
    publicAddresses: listPublicAddresses(database, found.machine),
    logServers: readLogServers(database),
    sameMachineId: 'sections' in found.audit ? findSameMachineId(database, id, found.audit) : [],
    wasThere: (key) => checked.has(key),
  };
}
