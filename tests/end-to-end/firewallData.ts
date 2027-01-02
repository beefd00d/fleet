import { eq } from 'drizzle-orm';
import { saveResults } from '../../src/server/checks/saveResults';
import { readSubject } from '../../src/server/checks/subject';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { location, machine, machineAddress, role, sshAccess, taskRequest } from '../../src/server/database/schema';
import { readSavedAudit, saveAudit } from '../../src/server/detection/savedAudit';
import { saveJobParameters } from '../../src/server/jobs/jobParameters';
import { databaseFileIn, parseWorkerSettings } from '../../src/server/settings';
import { parseAudit } from '../../src/shared';
import { succeeded, type Step } from '../../src/worker/jobContext';
import { firewallReader } from '../../src/worker/readMachine/readers/firewall';
import { createFullAudit, valueOf, type RecordedAudit } from '../systemAudit';

const settings = parseWorkerSettings({ NODE_ENV: 'test', FLEET_DATA_DIRECTORY: '/nowhere', FLEET_ADMIN_USER: 'alex' });
const outside = { answers: [], problems: [], notChecked: [] };
const ownerRule = {
  family: 'ipv4',
  action: 'allow',
  direction: 'in',
  protocol: 'tcp',
  to_address: '0.0.0.0/0',
  to_port: '8080',
  to_application: null,
  from_address: '203.0.113.0/24',
  from_port: 'any',
  from_application: null,
  interface_in: null,
  interface_out: null,
  log: null,
  comment: 'fleet owner',
};

/** `atlas` has a rule of the owner and a new user, `cobalt` is the central machine, and `granite` has its firewall off. */
function addMachines(database: Database) {
  const place = database.update(location).set({ inUse: true }).where(eq(location.unlocode, 'US NYC')).returning().get();
  const primaryRoleId = database.select().from(role).where(eq(role.code, 'app')).get()?.id;
  const audit = createFullAudit();
  valueOf<{ rules: object[] }>(audit, 'firewall.ufw_rules').rules.push(ownerRule, {
    ...ownerRule,
    to_port: '3306',
    comment: 'a comment that somebody made much longer than any table has room for, $(id)',
  });
  const save = (target: typeof machine.$inferSelect, isSetUp: boolean) => {
    const parsed = parseAudit(audit);
    if (!parsed) throw new Error('The recording has another form');
    const seenAt = new Date();
    parsed.generated_at = seenAt.toISOString();
    database.transaction((transaction) => {
      saveAudit(transaction, target.id, parsed, seenAt);
      firewallReader.read(transaction, { machine: target, audit: parsed, seenAt, outside, settings });
      const subject = readSubject(transaction, settings, { machine: target, audit: parsed, outside, now: seenAt });
      saveResults(transaction, subject, { isSetUp });
    });
  };
  const [atlas, cobalt, granite] = ['atlas', 'cobalt', 'granite'].map((name, index) =>
    database
      .insert(machine)
      .values({
        name,
        kind: 'vps',
        lifecycle: 'active',
        manageLevel: 'manage',
        isCentral: name === 'cobalt',
        primaryRoleId,
        locationId: place.id,
        sequence: index + 1,
        identifier: `app0${index + 1}.nyc`,
      })
      .returning()
      .get(),
  );
  if (!atlas || !cobalt || !granite) throw new Error('No machines');
  database
    .insert(machineAddress)
    .values({
      machineId: atlas.id,
      address: '100.64.0.9',
      family: 'ipv4',
      scope: 'tailnet',
      source: 'detected',
      firstSeenAt: new Date(),
    })
    .run();
  database
    .insert(sshAccess)
    .values({
      machineId: atlas.id,
      host: '100.64.0.9',
      port: 5822,
      username: 'alex',
      method: 'fleet_key',
      hostKey: 'ssh-ed25519 AAAAexample',
      status: 'working',
    })
    .run();
  save(atlas, true);
  const ofAtlas = structuredClone(audit.sections);
  const shield = { ...ownerRule, from_address: '0.0.0.0/0', comment: '' };
  const ofCobalt = valueOf<{ rules: (typeof shield)[] }>(audit, 'firewall.ufw_rules');
  ofCobalt.rules = [
    { ...shield, action: 'deny', to_port: '5822' },
    ...ofCobalt.rules.filter(({ to_port }) => !['22', '5822'].includes(to_port)),
    { ...shield, to_port: '5000:6000' },
  ];
  for (const [family, loaded] of Object.entries(
    valueOf<Record<string, { rules: string[] }>>(audit, 'firewall.ufw_loaded'),
  )) {
    loaded.rules = loaded.rules.filter((rule) => !/--dport (22|5822) /.test(rule));
    if (family === 'ipv4') {
      loaded.rules.unshift('-A ufw-user-input -p tcp -m tcp --dport 5822 -j DROP');
      loaded.rules.push('-A ufw-user-input -p tcp -m multiport --dports 5000:6000 -j ACCEPT');
    }
  }
  const openings = valueOf<object[]>(audit, 'firewall.ssh_openings');
  openings.splice(0, openings.length, {
    family: 'ipv4',
    rule: '-A ufw-user-input -p tcp -m multiport --dports 5000:6000 -j ACCEPT',
    source: null,
    ports: [5822],
  });
  valueOf<{ locked_down: boolean }>(audit, 'recovery.lockdown').locked_down = true;
  save(cobalt, true);
  audit.sections = ofAtlas;
  valueOf<object[]>(audit, 'accounts.login_users').push({
    name: 'mallory',
    user_id: 1001,
    group_id: 1001,
    home: '/home/mallory',
    shell: '/bin/bash',
    password: 'set',
  });
  save(atlas, false);
  for (const family of Object.values(valueOf<Record<string, { active: boolean }>>(audit, 'firewall.ufw_loaded'))) {
    family.active = false;
  }
  save(granite, true);
}

/** For `startOwnFleet`. */
export const startWithMachines = { installer: true, prepare: addMachines, environment: { FLEET_ADMIN_USER: 'alex' } };

/** Stands in for the check after a job: the machine now has the rule of the owner for another port. */
export function finishCheck(dataDirectory: string, port: string) {
  const database = openDatabase(databaseFileIn(dataDirectory));
  try {
    const target = database.select().from(machine).where(eq(machine.name, 'atlas')).get();
    const audit = target && readSavedAudit(database, target.id)?.audit;
    if (!target || !audit) throw new Error('No audit');
    const { rules } = valueOf<{ rules: (typeof ownerRule)[] }>(audit as RecordedAudit, 'firewall.ufw_rules');
    for (const rule of rules) if (rule.to_port === ownerRule.to_port) rule.to_port = port;
    const seenAt = new Date();
    audit.generated_at = seenAt.toISOString();
    database.transaction((transaction) => {
      saveAudit(transaction, target.id, audit, seenAt);
      firewallReader.read(transaction, { machine: target, audit, seenAt, outside, settings });
      const { changes } = transaction.delete(taskRequest).where(eq(taskRequest.machineId, target.id)).run();
      if (changes === 0) throw new Error('No check was asked for');
    });
  } finally {
    database.$client.close();
  }
}

/** Stands in for what the worker finds out about a change. */
export const showChanges =
  (changes: string[], notes: string[]): Step =>
  ({ database, job }) => {
    database.transaction((transaction) =>
      saveJobParameters(transaction, job.id, { preview: { changes, notes, hash: 'example' } }),
    );
    return Promise.resolve(succeeded);
  };
