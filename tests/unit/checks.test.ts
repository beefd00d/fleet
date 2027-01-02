import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { desc, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptCheck, startFirewallChecks } from '../../src/server/checks/accept';
import { compare } from '../../src/server/checks/compare';
import { judges } from '../../src/server/checks/judges';
import { itemOfRule } from '../../src/server/checks/judges/firewall';
import { fillTemplate, ownFirewallFiles, readFirewallTemplates } from '../../src/server/checks/ownFirewallFiles';
import type { OutsideLook, Subject } from '../../src/server/checks/observation';
import { listPortsThatAnswered } from '../../src/server/checks/portsThatAnswered';
import { markOfList } from '../../src/server/checks/reviewLists';
import { splitChecks } from '../../src/components/checks/checkText';
import {
  checkNow,
  listForeignAccess,
  listFindings,
  readChecksPage,
  readMachineChecks,
} from '../../src/server/checks/readChecks';
import { saveRegistration } from '../../src/server/dokploy/registration';
import { listOpenFindings } from '../../src/server/checks/openFindings';
import { saveResults } from '../../src/server/checks/saveResults';
import { readSubject } from '../../src/server/checks/subject';
import type { Database } from '../../src/server/database/connection';
import {
  checkResult,
  event,
  expectedState,
  job,
  jobStep,
  machine,
  machineAddress,
  notification,
  role,
  snapshot,
  sshAccess,
  taskRequest,
  updateState,
} from '../../src/server/database/schema';
import { listEvents, recordEvent } from '../../src/server/events/events';
import { saveLogServer } from '../../src/server/logServers/logServers';
import { readMonitoring } from '../../src/server/machines/monitoring';
import { parseWorkerSettings } from '../../src/server/settings';
import { forgetRules } from '../../src/server/firewall/forgetRules';
import { parseAudit, rejectedText, ufwRuleSchema, type CheckKey, type JobType, type JsonValue } from '../../src/shared';
import { listMachineUpdates } from '../../src/server/updatesOfMachines/listMachineUpdates';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

vi.mock('../../src/server/formatMoment', () => ({ formatMoment: (moment: Date) => moment.toISOString() }));

type Sections = Record<
  string,
  Record<string, { status: string; value?: unknown; reason?: string; problems?: string[] }>
>;
const recorded = readFileSync('tests/recorded/fleetAudit/machine-after-setup.json', 'utf8');
const settings = parseWorkerSettings({ NODE_ENV: 'test', FLEET_DATA_DIRECTORY: '/nowhere', FLEET_ADMIN_USER: 'alex' });
const hour = 60 * 60 * 1000;
const lookedAt: OutsideLook = {
  answers: [22, 5822].map((port) => ({ address: '192.0.2.7', family: 'ipv4', port, answer: 'silent', isSsh: false })),
  problems: [],
  notChecked: [],
};

let database: Database;
let machineId: string;
let now: Date;
let sections: Sections;
let outside: OutsideLook;
beforeEach(async () => {
  database = await createDatabase();
  machineId = prepareMachines(database).addMachine({
    name: 'atlas',
    lifecycle: 'active',
    manageLevel: 'manage',
    tailnetName: 'atlas',
  }).id;
  const seen = { firstSeenAt: new Date(), lastSeenAt: new Date() };
  database
    .insert(machineAddress)
    .values({ machineId, address: '192.0.2.7', family: 'ipv4', scope: 'public', source: 'detected', ...seen })
    .run();
  now = new Date('2026-12-30T12:00:00Z');
  sections = (JSON.parse(recorded) as { sections: Sections }).sections;
  outside = structuredClone(lookedAt);
  // As after the lockdown: only the port of Fleet.
  for (const name of ['listening', 'at_next_start']) {
    const answer = sections.ssh?.[name];
    if (!answer) throw new Error(name);
    answer.value =
      name === 'listening'
        ? (answer.value as { port: number }[]).filter(({ port }) => port === 5822)
        : [{ unit: 'ssh.socket', ports: [5822] }];
  }
  set('firewall.ssh_openings', []);
});

const place = (name: string) => {
  const [section = '', part = ''] = name.split('.');
  return { parts: (sections[section] ??= {}), part };
};
function setAnswer(name: string, answer: Sections[string][string]) {
  const { parts, part } = place(name);
  parts[part] = answer;
}
const set = (name: string, value: unknown) => setAnswer(name, { status: 'known', value });
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- each test says what it expects there
const valueOf = <Value>(name: string) => {
  const { parts, part } = place(name);
  return parts[part]?.value as Value;
};

/** One check of the machine as it is now, a few hours after the one before. */
function check({ problem, isSetUp = false, keys }: { problem?: string; isSetUp?: boolean; keys?: CheckKey[] } = {}) {
  now = new Date(now.getTime() + 6 * hour);
  const audit = problem
    ? { problem }
    : parseAudit({ schema_version: 1, ...(JSON.parse(recorded) as object), sections });
  if (!audit) throw new Error('The audit of this test has a wrong form');
  const target = database.select().from(machine).get();
  if (!target) throw new Error('No machine');
  database.transaction((transaction) =>
    saveResults(transaction, readSubject(transaction, settings, { machine: target, audit, outside, now }), {
      isSetUp,
      ...(keys && { keys }),
    }),
  );
}
const read = (key: CheckKey) => {
  const found = readMachineChecks(database, machineId, now).checks.find((entry) => entry.key === key);
  if (!found) throw new Error(`No result of ${key}`);
  return found;
};
const open = () =>
  readMachineChecks(database, machineId, now).checks.flatMap(({ key, differences }) => differences.map(() => key));
const messages = () => database.select().from(notification).all();
const accept = (key: CheckKey, seen = read(key).differences.map(({ mark }) => mark)) =>
  acceptCheck(database, { machineId, checkKey: key, reason: 'I did this', seen }, 'alex@example.dev');
const acceptAll = () => {
  for (const key of new Set(open())) expect(accept(key)).toEqual({ ok: true });
};
const addUser = (name: string) =>
  set('accounts.login_users', [
    ...valueOf<object[]>('accounts.login_users'),
    { name, user_id: 1001, group_id: 1001, home: `/home/${name}`, shell: '/bin/bash', password: 'set' },
  ]);
const removeUser = (name: string) =>
  set(
    'accounts.login_users',
    valueOf<{ name: string }[]>('accounts.login_users').filter((user) => user.name !== name),
  );
const finishJob = (type: JobType, parameters: object = {}) =>
  database
    .insert(job)
    .values({
      type,
      parameters: parameters as never,
      machineId,
      status: 'succeeded',
      startedAt: new Date(now.getTime() + hour),
      finishedAt: new Date(now.getTime() + 2 * hour),
    })
    .run();
const rule = (port: string, comment = '') => ({
  action: 'allow',
  direction: 'in',
  protocol: 'tcp',
  family: 'ipv4',
  interface_in: null,
  interface_out: null,
  to_address: '0.0.0.0/0',
  to_port: port,
  to_application: null,
  from_address: '0.0.0.0/0',
  from_port: 'any',
  from_application: null,
  log: null,
  comment,
});
const addRule = (added: ReturnType<typeof rule>) => {
  const answer = valueOf<{ rules: object[] }>('firewall.ufw_rules');
  set('firewall.ufw_rules', { ...answer, rules: [...answer.rules, added] });
  valueOf<{ ipv4: { rules: string[] } }>('firewall.ufw_loaded').ipv4.rules.push(
    `-A ufw-user-input -p tcp -m tcp --dport ${added.to_port} -j ACCEPT`,
  );
};

const readOwnFile = (name: string, { isLocked = true, isWeb = true } = {}) => {
  const template = readFirewallTemplates('bootstrap').get(name) ?? '';
  return fillTemplate(name, template, { isLocked, isWeb, isCentral: false }) ?? '';
};

describe('a machine that Fleet has set up', () => {
  beforeEach(() => check({ isSetUp: true }));

  describe('at home', () => {
    const restoreProgram = () => open().filter((key) => key === 'recovery_restore_ssh');
    const lockedDown = (isLockedDown: boolean) =>
      set('recovery.lockdown', { ...valueOf<object>('recovery.lockdown'), locked_down: isLockedDown });
    beforeEach(() => void database.update(machine).set({ hosting: 'home' }).run());

    it('needs no way back in while Fleet has left SSH open there', () => {
      check();
      expect(restoreProgram()).toEqual([]);
      lockedDown(true);
      check();
      expect(restoreProgram()).toHaveLength(1);
    });

    it('keeps the finding when the machine does not say whether SSH was closed', () => {
      setAnswer('recovery.lockdown', { status: 'unknown', reason: 'no answer' });
      check();
      expect(restoreProgram()).toHaveLength(1);
    });

    it('is still found when SSH answers from the internet', () => {
      const address = '2001:db8::7';
      outside.answers = [{ address, family: 'ipv6', port: 5822, answer: 'open', isSsh: true }];
      check();
      expect(open()).toContain('ssh_public_ports');
    });

    it('needs a way back in as any other machine does when it is rented', () => {
      database.update(machine).set({ hosting: 'provider' }).run();
      lockedDown(false);
      check();
      expect(restoreProgram()).toHaveLength(1);
    });
  });

  describe('whose public SSH was never closed', () => {
    const answers: OutsideLook['answers'] = [22, 5822].map((port) => ({
      address: '192.0.2.7',
      family: 'ipv4',
      port,
      answer: 'open',
      isSsh: true,
    }));
    const removeProgram = () => {
      set('recovery.fleet_restore_ssh', { present: false });
      const [first] = valueOf<object[]>('ssh.listening');
      set('ssh.listening', [...valueOf<object[]>('ssh.listening'), { ...first, port: 22 }]);
      set('firewall.ssh_openings', [{ family: 'ipv4', rule: '-A x', source: null, ports: [22, 5822] }]);
    };
    beforeEach(() => {
      database.delete(snapshot).run();
      database.delete(checkResult).run();
      database.update(machine).set({ isCentral: true, manageLevel: 'monitor' }).run();
      const answer = { locked_down: false, confirmed_at: null, restore_goes_back_to: null };
      set('recovery.lockdown', answer);
      removeProgram();
      outside.answers = answers;
    });

    it('needs no way back in yet, and says how the Fleet host is closed', () => {
      check();
      expect(read('ssh_public_ports').title).toBe('Public SSH was never closed');
      expect(read('ssh_public_ports').advice).toContain('./bootstrap/install.sh --lockdown atlas');
      expect(read('ssh_public_ports').advice).not.toContain('only monitors');
      expect(open()).not.toContain('recovery_restore_ssh');
    });

    it('needs one when SSH was closed before, also when the mark is gone', () => {
      set('recovery.lockdown', {
        locked_down: false,
        confirmed_at: null,
        restore_goes_back_to: '2026-12-01T00:00:00Z',
      });
      check();
      expect(open()).toContain('recovery_restore_ssh');
    });

    it('needs one when the machine does not say whether it was closed', () => {
      setAnswer('recovery.lockdown', { status: 'unknown', reason: 'no answer' });
      check();
      expect(open()).toContain('recovery_restore_ssh');
    });
  });

  describe('the protection against updates that open SSH', () => {
    const guard = (values: object) =>
      set('firewall.package_guard', { has_program: true, has_settings: true, is_used: true, ...values });
    const closed = (isClosed: boolean) =>
      set('recovery.lockdown', { ...valueOf<object>('recovery.lockdown'), locked_down: isClosed });
    const values = () => read('firewall_package_guard').differences.map(({ actual }) => actual);

    it('is needed only where public SSH is closed', () => {
      guard({ has_program: false, has_settings: false, is_used: false });
      closed(false);
      check();
      expect(open()).not.toContain('firewall_package_guard');
      closed(true);
      check();
      expect(values()).toEqual(['The protection is not installed']);
      guard({});
      check();
      expect(read('firewall_package_guard').state).toBe('ok');
    });

    it('is found when a later setting of apt turns it off', () => {
      closed(true);
      guard({ is_used: false });
      check();
      expect(values()).toEqual(['Another setting of apt turns the protection off']);
      // The role leaves the setting of somebody else there.
      expect(read('firewall_package_guard').differences.map(({ canFix }) => canFix)).toEqual([false]);
      guard({ has_program: false, is_used: false });
      check();
      expect(read('firewall_package_guard').differences.map(({ canFix }) => canFix)).toEqual([true]);
    });
  });

  it('has nothing open, and stays so', () => {
    check();
    expect(open().filter((key) => key !== 'recovery_restore_ssh')).toEqual([]);
    expect(read('accounts_logins').state).toBe('ok');
    expect(messages()).toEqual([]);
  });

  const changes: Record<string, { change: () => void; key: CheckKey }> = {
    'UFW is off': {
      key: 'firewall_on',
      change: () => {
        const accepted = {
          active: false,
          policies: { input: 'ACCEPT', forward: 'ACCEPT', output: 'ACCEPT' },
          rules: [],
        };
        set('firewall.ufw_loaded', { ipv4: accepted, ipv6: accepted });
        const ufw = valueOf<object>('firewall.ufw_settings');
        set('firewall.ufw_settings', { ...ufw, starts_at_boot: false });
      },
    },
    'SSH is on a public port': {
      key: 'ssh_listening',
      change: () => {
        const [first] = valueOf<object[]>('ssh.listening');
        set('ssh.listening', [...valueOf<object[]>('ssh.listening'), { ...first, port: 2222 }]);
        set('exposure.listening', [...valueOf<object[]>('exposure.listening'), { ...first, port: 2222 }]);
      },
    },
    'there is a new user': { key: 'accounts_logins', change: () => addUser('mallory') },
    'there is a new key': {
      key: 'ssh_keys',
      change: () => {
        const files = valueOf<{ user: string; keys: object[] }[]>('ssh.authorized_keys');
        const key = { type: 'ssh-ed25519', fingerprint: 'SHA256:new', comment: 'x', options: [] };
        files.find(({ user }) => user === 'alex')?.keys.push(key);
      },
    },
    'a container publishes a port': {
      key: 'exposure_containers',
      change: () =>
        set('exposure.container_ports', {
          containers: [
            {
              container: 'web',
              image: 'nginx:1',
              protocol: 'tcp',
              address: '0.0.0.0',
              port: 8081,
              container_port: 80,
              scope: 'any',
            },
          ],
          services: [],
        }),
    },
  };
  it.each(Object.entries(changes))('says once that %s, until the owner accepts it', (_, { change, key }) => {
    change();
    check();
    expect(open()).toContain(key);
    expect(read(key)).toMatchObject({ state: 'changed', severity: 'critical' });
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toMatchObject({ kind: 'finding', severity: 'critical', machineId });
    check();
    expect(messages()).toHaveLength(1);
    acceptAll();
    expect(open()).not.toContain(key);
    check();
    expect(open()).not.toContain(key);
    expect(messages()).toHaveLength(1);
  });

  describe('a UDP port that changes', () => {
    const timesyncd = {
      executable: '/usr/lib/systemd/systemd-timesyncd',
      program: 'systemd-timesyn',
      unit: 'systemd-timesyncd.service',
      user: 'systemd-timesync',
    };
    const listenOn = (port: number, processes: object[], protocol = 'udp') =>
      set('exposure.listening', [
        ...valueOf<object[]>('exposure.listening'),
        { address: '0.0.0.0', interface: null, port, processes, protocol, scope: 'any' },
      ]);

    it('is no finding while the time program of the system waits for an answer', () => {
      listenOn(45_123, [timesyncd]);
      check();
      expect(open()).not.toContain('exposure_programs');
      expect(messages()).toEqual([]);
    });

    it.each<[string, number, object[], string?]>([
      ['a port that somebody chose', 1123, [timesyncd]],
      ['another unit', 45_123, [{ ...timesyncd, unit: 'x.service' }]],
      ['another program', 45_123, [{ ...timesyncd, executable: '/tmp/systemd-timesyncd' }]],
      ['a second program', 45_123, [timesyncd, { ...timesyncd, executable: '/usr/bin/nc' }]],
      ['no known program', 45_123, []],
      ['TCP', 45_123, [timesyncd], 'tcp'],
    ])('is one with %s', (_, port, processes, protocol) => {
      listenOn(port, processes, protocol);
      check();
      expect(open()).toContain('exposure_programs');
      expect(messages()).toHaveLength(1);
    });
  });

  it('tells the owner about a second user while the first one is open, and keeps when each was seen', () => {
    addUser('mallory');
    check();
    const [first] = read('accounts_logins').differences;
    addUser('eve');
    check();
    expect(messages()).toHaveLength(2);
    expect(messages()[1]?.body).toContain('eve');
    expect(messages()[1]?.body).not.toContain('mallory');
    expect(read('accounts_logins').differences.find(({ id }) => id === first?.id)?.firstSeenAt).toBe(
      first?.firstSeenAt,
    );
  });

  it('accepts only what the owner saw', () => {
    addUser('mallory');
    check();
    const seen = read('accounts_logins').differences.map(({ mark }) => mark);
    addUser('eve');
    check();
    expect(accept('accounts_logins', seen)).toEqual({ ok: true });
    expect(read('accounts_logins')).toMatchObject({ state: 'changed', differences: [{ id: 'user|eve' }] });
  });

  it('accepts nothing when the thing itself changed after the page was loaded', () => {
    addUser('mallory');
    check();
    const seen = read('accounts_logins').differences.map(({ mark }) => mark);
    removeUser('mallory');
    set('accounts.login_users', [
      ...valueOf<object[]>('accounts.login_users'),
      { name: 'mallory', user_id: 0, group_id: 0, home: '/root', shell: '/bin/bash', password: 'set' },
    ]);
    check();
    expect(accept('accounts_logins', seen)).toMatchObject({ ok: false });
    expect(read('accounts_logins').state).toBe('changed');
  });

  it('tells it again when something that was accepted went away and came back', () => {
    addUser('mallory');
    check();
    acceptAll();
    removeUser('mallory');
    check();
    expect(read('accounts_logins').state).toBe('ok');
    addUser('mallory');
    check();
    expect(read('accounts_logins').state).toBe('changed');
    expect(messages()).toHaveLength(2);
  });

  it('tells it again when a finding was put right and comes back', () => {
    addUser('mallory');
    check();
    removeUser('mallory');
    check();
    expect(read('accounts_logins').state).toBe('ok');
    addUser('mallory');
    check();
    expect(messages()).toHaveLength(2);
  });

  it('keeps an open finding while the machine does not answer, and warns after a day', () => {
    addUser('mallory');
    check();
    check({ problem: 'no response in time' });
    const row = database
      .select()
      .from(checkResult)
      .all()
      .find(({ checkKey }) => checkKey === 'accounts_logins');
    expect(row).toMatchObject({ status: 'unknown', lastKnownStatus: 'changed', lastKnownSeverity: 'critical' });
    expect(open()).toContain('accounts_logins');
    expect(
      database
        .select()
        .from(checkResult)
        .all()
        .filter(({ status }) => status === 'ok'),
    ).toEqual([]);
    const { unknownSince } = read('accounts_logins');
    for (let count = 0; count < 5; count += 1) check({ problem: 'no response in time' });
    expect(read('accounts_logins')).toMatchObject({ unknownSince, isUnknownTooLong: true });
    const warnings = listFindings(database, now).filter(({ title }) => title.startsWith('Cannot be read since '));
    expect(warnings).toMatchObject([{ severity: 'warning', text: expect.stringContaining('no response') as string }]);
    check();
    expect(read('accounts_logins')).toMatchObject({ state: 'changed', unknownSince: null });
    expect(messages()).toHaveLength(1);
  });

  it('keeps an accepted finding accepted while the machine does not answer', () => {
    addUser('mallory');
    check();
    check({ problem: 'no response in time' });
    acceptAll();
    expect(read('accounts_logins')).toMatchObject({ state: 'unknown', differences: [] });
    check();
    expect(read('accounts_logins').state).toBe('ok');
  });

  it('expects nothing of a finding about the firewall that was accepted while nobody could see it', () => {
    const loaded = () =>
      valueOf<{ ipv4: { active: boolean; policies: { input: string } } }>('firewall.ufw_loaded').ipv4;
    loaded().policies.input = 'ACCEPT';
    check();
    const { differences } = read('firewall_defaults');
    expect(differences).toHaveLength(1);
    loaded().active = false;
    check();
    expect(read('firewall_defaults').differences).toEqual(differences);
    expect(accept('firewall_defaults')).toEqual({ ok: true });
    check();
    expect(read('firewall_defaults').differences).toEqual([]);
    const told = messages().length;
    loaded().active = true;
    check();
    expect(read('firewall_defaults')).toMatchObject({ state: 'changed', differences: [{ severity: 'critical' }] });
    expect(messages()).toHaveLength(told + 1);
  });

  it('expects nothing of a finding about updates that was accepted while nobody could see it', () => {
    const wanted = valueOf<object>('services.automatic_updates');
    const isOff = () => read('updates_automatic').differences.map(({ actual }) => actual);
    set('services.automatic_updates', { ...wanted, turned_on: false });
    check();
    expect(isOff()).toEqual(['Turned off']);
    setAnswer('services.automatic_updates', { status: 'unknown', reason: 'no answer' });
    check();
    expect(isOff()).toEqual(['Turned off']);
    expect(accept('updates_automatic')).toEqual({ ok: true });
    check();
    expect(isOff()).toEqual([]);
    set('services.automatic_updates', { ...wanted, turned_on: false });
    check();
    expect(isOff()).toEqual(['Turned off']);
    // What was seen stays accepted.
    expect(accept('updates_automatic')).toEqual({ ok: true });
    setAnswer('services.automatic_updates', { status: 'unknown', reason: 'no answer' });
    check();
    set('services.automatic_updates', { ...wanted, turned_on: false });
    check();
    expect(isOff()).toEqual([]);
  });

  it('takes a part of an answer never for the whole', () => {
    addUser('mallory');
    check();
    const users = valueOf<{ name: string }[]>('accounts.login_users').filter(({ name }) => name === 'root');
    setAnswer('accounts.login_users', { status: 'partial', value: users, problems: ['/etc/passwd cannot be read'] });
    check();
    expect(read('accounts_logins')).toMatchObject({ state: 'unknown', differences: [{ id: 'user|mallory' }] });
    setAnswer('accounts.login_users', { status: 'known', value: 'something else' });
    check();
    expect(read('accounts_logins').state).toBe('unknown');
  });

  const addsPort = (port: string) => ({
    change: {
      type: 'firewall_rules',
      add: [{ action: 'allow', protocol: 'tcp', port, source: null }],
      remove: [],
    },
    preview: {
      changes: [`Adds the rule IPv4: allow in tcp to anywhere port ${port} from anywhere (fleet owner)`],
      notes: [],
      hash: 'a',
    },
  });

  it('takes only the rule that the job made into the expected state', () => {
    addRule(rule('8443', 'fleet owner'));
    addUser('mallory');
    finishJob('change_firewall', addsPort('8443'));
    check();
    expect(read('firewall_rules').state).toBe('ok');
    expect(open()).toEqual(expect.arrayContaining(['accounts_logins']));
    // Somebody else gives a rule the same comment while the job runs.
    addRule(rule('9000', 'fleet owner'));
    finishJob('change_firewall', addsPort('9001'));
    check();
    expect(read('firewall_rules').differences.map(({ actual }) => actual)).toEqual(
      expect.arrayContaining([expect.stringContaining('9000')]),
    );
  });

  it('takes nothing for the work of a preview, or of a job that has not ended well', () => {
    addRule(rule('8443', 'fleet owner'));
    finishJob('preview_change', addsPort('8443'));
    check();
    expect(read('firewall_rules').state).toBe('changed');
    database.delete(job).run();
    finishJob('change_firewall', addsPort('8443'));
    for (const status of ['running', 'failed', 'cancelled'] as const) {
      database.update(job).set({ status }).run();
      check();
      expect(read('firewall_rules').state, status).toBe('changed');
    }
  });

  it('expects what a check has found while the job was still running, once it has ended', () => {
    const startedAt = new Date(now.getTime() + 5 * hour);
    addRule(rule('8443', 'fleet owner'));
    check();
    expect(read('firewall_rules').state).toBe('changed');
    finishJob('change_firewall', addsPort('8443'));
    database.update(job).set({ startedAt }).run();
    check();
    expect(read('firewall_rules').state).toBe('ok');
  });

  it("makes no finding of what is loaded for the owner's own rule while a rule of somebody else is open", () => {
    addRule(rule('4444'));
    check();
    const before = read('firewall_rules').differences.map(({ id }) => id);
    addRule(rule('8443', 'fleet owner'));
    finishJob('change_firewall', addsPort('8443'));
    check();
    expect(read('firewall_rules').differences.map(({ id }) => id)).toEqual(before);
    expect(JSON.stringify(read('firewall_rules').differences)).not.toContain('8443');
  });

  it("expects neither a rule that the owner removed nor what was loaded for it, while another one's is open", () => {
    const own = rule('8443', 'fleet owner');
    addRule(own);
    finishJob('change_firewall', addsPort('8443'));
    check();
    addRule(rule('4444'));
    check();
    const before = read('firewall_rules').differences.map(({ id }) => id);
    const answer = valueOf<{ rules: { to_port: string }[] }>('firewall.ufw_rules');
    set('firewall.ufw_rules', { ...answer, rules: answer.rules.filter(({ to_port }) => to_port !== '8443') });
    const loaded = valueOf<{ ipv4: { rules: string[] } }>('firewall.ufw_loaded').ipv4;
    loaded.rules = loaded.rules.filter((text) => !text.includes('8443'));
    database.transaction((transaction) => forgetRules(transaction, machineId, [ufwRuleSchema.parse(own)]));
    finishJob('change_firewall', {
      change: { type: 'firewall_rules', add: [], remove: [own] },
      preview: { changes: ['Removes the rule'], notes: [], hash: 'a' },
    });
    check();
    expect(read('firewall_rules').differences.map(({ id }) => id)).toEqual(before);
  });

  it.each([
    ['set_up_machine', {}],
    ['lock_down_machine', {}],
    ['fix_check', { change: { type: 'role', tag: 'firewall' } }],
  ] as [JobType, object][])('does not credit %s with a rule that only has the comment of Fleet', (type, parameters) => {
    addRule(rule('8700', 'fleet'));
    finishJob(type, parameters);
    check();
    expect(read('firewall_rules').differences).toEqual(
      expect.arrayContaining([expect.objectContaining({ actual: expect.stringContaining('8700') })]),
    );
  });

  it.each([
    ['set_up_machine', {}],
    ['lock_down_machine', {}],
    ['fix_check', { change: { type: 'role', tag: 'firewall' } }],
  ] as [JobType, object][])('credits %s with the logging of UFW, and with no other loaded line', (type, parameters) => {
    const { rules } = valueOf<{ ipv4: { rules: string[] } }>('firewall.ufw_loaded').ipv4;
    const opening = '-A ufw-before-input -p tcp -m tcp --dport 22 -j ACCEPT';
    const logging = '-A ufw-before-logging-input -m conntrack --ctstate NEW -j LOG --log-prefix "[UFW AUDIT] "';
    const disguised = '-A ufw-user-input -p tcp -m tcp --dport 22 -m comment --comment "x -j LOG y" -j ACCEPT';
    const refusal = '-A ufw-not-local -j DROP';
    rules.splice(rules.indexOf(refusal), 1);
    rules.push(opening, logging, disguised);
    finishJob(type, parameters);
    check();
    const found = read('firewall_rules').differences.map(({ actual, expected }) => actual ?? `gone: ${expected}`);
    expect(found.sort()).toEqual([
      `Loaded over IPv4: ${opening}`,
      `Loaded over IPv4: ${disguised}`,
      `gone: Loaded over IPv4: ${refusal}`,
    ]);
  });

  it.each([
    ['before the job', true],
    ['while the job ran', false],
  ])('credits no job with an order of the rules that somebody made %s', (_when, isSeenBefore) => {
    const answer = valueOf<{ rules: object[] }>('firewall.ufw_rules');
    const refusal = { ...rule('any'), action: 'deny', protocol: 'any', from_address: '203.0.113.7' };
    const setRules = (rules: object[]) => set('firewall.ufw_rules', { ...answer, rules });
    setRules([refusal, ...answer.rules]);
    check();
    acceptAll();
    check();
    expect(read('firewall_rules').state).toBe('ok');
    setRules([...answer.rules, refusal]);
    if (isSeenBefore) {
      check();
      expect(read('firewall_rules').differences).toHaveLength(1);
    }
    finishJob('fix_check', { change: { type: 'role', tag: 'firewall' } });
    check();
    expect(read('firewall_rules').differences.map(({ id }) => id)).toEqual(['order']);
    check();
    expect(read('firewall_rules').differences.map(({ id }) => id)).toEqual(['order']);
  });

  it('says in words which rules changed places, and ends that when they are right, also after a rule of the owner came', () => {
    const answer = valueOf<{ rules: object[] }>('firewall.ufw_rules');
    const [refusal, opening] = [{ ...rule('8850'), action: 'deny', from_address: '203.0.113.9' }, { ...rule('8850') }];
    const loaded = valueOf<{ ipv4: { rules: string[] } }>('firewall.ufw_loaded').ipv4;
    const setRules = (...rules: object[]) =>
      set('firewall.ufw_rules', { ...answer, rules: [...answer.rules, ...rules] });
    setRules(refusal, opening);
    check();
    acceptAll();
    setRules(opening, refusal);
    check();
    const [difference] = read('firewall_rules').differences;
    expect(difference?.actual).toMatch(
      /^Order of the rules: "IPv4: allow in tcp .* 8850 .*" before "IPv4: deny in tcp .*"$/,
    );
    expect(difference?.expected).toMatch(/^Order of the rules: "IPv4: deny in tcp .*" before "IPv4: allow in tcp .*"$/);

    const added = [
      rule('8851', 'fleet owner'),
      { ...rule('8852', 'fleet owner'), action: 'deny', from_address: '203.0.113.9' },
    ];
    loaded.rules.push(
      '-A ufw-user-input -p tcp -m tcp --dport 8851 -j ACCEPT',
      '-A ufw-user-input -s 203.0.113.9/32 -p tcp -m tcp --dport 8852 -j DROP',
    );
    const withAdded = (...rules: object[]) =>
      set('firewall.ufw_rules', { ...answer, rules: [added[1], ...answer.rules, ...rules, added[0]] });
    withAdded(opening, refusal);
    finishJob('change_firewall', {
      change: { type: 'firewall_rules', add: [], remove: [] },
      preview: {
        changes: added.map((entry) => `Adds the rule ${itemOfRule(ufwRuleSchema.parse(entry)).value}`),
        notes: [],
        hash: 'a',
      },
    });
    check();
    expect(read('firewall_rules').differences).toMatchObject([difference ?? {}]);
    withAdded(refusal, opening);
    check();
    expect(read('firewall_rules').differences).toEqual([]);
  });

  it('expects the file for a reload that a lockdown wrote, and no other content of it', () => {
    database.update(machine).set({ hosting: 'home' }).run();
    const answer = valueOf<{ other_files_sha256: object }>('firewall.ufw_rules');
    const content = (isLocked: boolean) => readOwnFile('before.init', { isLocked, isWeb: false });
    const setFile = (text: string) => {
      const hash = createHash('sha256').update(text).digest('hex');
      set('firewall.ufw_rules', {
        ...answer,
        other_files_sha256: { ...answer.other_files_sha256, 'before.init': hash },
      });
      check();
    };
    const lock = (isLocked: boolean) =>
      set('recovery.lockdown', { ...valueOf<object>('recovery.lockdown'), locked_down: isLocked });
    expect(content(false)).toContain('--dports 22,5822 -j RETURN');
    expect(content(true)).not.toContain('5822');
    lock(false);
    setFile(content(false));
    expect(read('firewall_rules').differences).toEqual([]);
    lock(true);
    setFile(`${content(true)}iptables -I INPUT -j ACCEPT\n`);
    finishJob('lock_down_machine');
    check();
    expect(read('firewall_rules').differences).toHaveLength(1);
    setFile(content(true));
    expect(read('firewall_rules').differences).toEqual([]);
    setFile(content(false));
    expect(read('firewall_rules').differences).toHaveLength(1);
  });

  it('takes the order for wrong only where one packet fits a rule that lets in and one that does not', () => {
    const answer = valueOf<{ rules: object[] }>('firewall.ufw_rules');
    const refusing = (port: string, values: object = {}) => ({ ...rule(port), action: 'deny', ...values });
    const setRules = (...rules: object[]) => {
      set('firewall.ufw_rules', { ...answer, rules: [...answer.rules, ...rules] });
      check();
    };
    const isFound = (first: object, second: object) => {
      setRules(first, second);
      if (read('firewall_rules').differences.length > 0) acceptAll();
      setRules(second, first);
      return read('firewall_rules').differences.length > 0;
    };
    expect(isFound(refusing('8861'), rule('8862'))).toBe(false);
    expect(isFound(refusing('8863'), { ...refusing('8863'), action: 'reject', from_address: '203.0.113.9' })).toBe(
      false,
    );
    expect(
      isFound(refusing('8864', { from_address: '203.0.113.9' }), { ...rule('8864'), from_address: '198.51.100.0/24' }),
    ).toBe(false);
    expect(isFound(refusing('8865', { protocol: 'udp' }), rule('8865'))).toBe(false);
    expect(isFound(refusing('8866'), rule('8860:8870'))).toBe(true);
    expect(
      isFound(refusing('8869', { from_address: '10.0.0.1/255.0.255.0' }), {
        ...rule('8869'),
        from_address: '10.0.0.0/8',
      }),
    ).toBe(true);
    expect(
      isFound(refusing('8867', { from_address: '203.0.113.9' }), { ...rule('8867'), from_address: '203.0.113.0/24' }),
    ).toBe(true);
    expect(isFound(refusing('any', { protocol: 'any', from_address: '203.0.113.8' }), rule('8868'))).toBe(true);
  });

  it('looks for silent machines too, once there is a log server', () => {
    const ask = () => {
      checkNow(database, { machineId, actor: 'owner@example.dev', auditDirectory: undefined });
      return database.select({ taskKey: taskRequest.taskKey }).from(taskRequest).all();
    };
    expect(ask()).not.toContainEqual({ taskKey: 'log_silence' });
    database.transaction((transaction) => saveLogServer(transaction, { machineId, address: '100.64.0.7', port: 9427 }));
    expect(ask()).toContainEqual({ taskKey: 'log_silence' });
  });

  it('says of the Fleet host when it looked at itself, and how to get a new answer', () => {
    const auditDirectory = createTemporaryDirectory();
    const ask = () => checkNow(database, { machineId, actor: 'owner@example.dev', auditDirectory });
    expect(ask()).toEqual({ ok: true, message: 'The check has started. It can take up to 3 minutes' });
    database.update(machine).set({ isCentral: true }).run();
    const never = ask();
    expect(never).toMatchObject({
      message: expect.stringContaining('once an hour. Fleet is reading the latest result'),
    });
    expect(never).toMatchObject({ message: expect.stringContaining('sudo systemctl start fleet-audit') });
    const write = (minutes: number) =>
      writeFileSync(
        join(auditDirectory, 'latest.json'),
        JSON.stringify({
          ...(JSON.parse(recorded) as object),
          generated_at: new Date(Date.now() - minutes * 60_000).toISOString(),
        }),
      );
    write(20);
    expect(ask()).toMatchObject({ message: expect.stringMatching(/last at .* and next at about /) });
    write(90);
    expect(ask()).not.toMatchObject({ message: expect.stringContaining('next at') });
  });

  it('expects an accepted refusal with the comment of Fleet no more after the role took it away', () => {
    const answer = valueOf<{ rules: object[] }>('firewall.ufw_rules');
    const loaded = valueOf<{ ipv4: { rules: string[] } }>('firewall.ufw_loaded').ipv4;
    const before = [...loaded.rules];
    set('firewall.ufw_rules', { ...answer, rules: [...answer.rules, { ...rule('8700', 'fleet'), action: 'deny' }] });
    loaded.rules.push('-A ufw-user-input -p tcp -m tcp --dport 8700 -j DROP');
    check();
    acceptAll();
    set('firewall.ufw_rules', answer);
    loaded.rules = before;
    finishJob('fix_check', { change: { type: 'role', tag: 'firewall' } });
    check();
    expect(read('firewall_rules').differences).toEqual([]);
  });

  it('takes the machine for locked while it does not say so', () => {
    set('recovery.lockdown', { ...valueOf<object>('recovery.lockdown'), locked_down: true });
    const answer = valueOf<{ rules: { to_port: string }[] }>('firewall.ufw_rules');
    set('firewall.ufw_rules', { ...answer, rules: answer.rules.filter(({ to_port }) => to_port !== '22') });
    check();
    acceptAll();
    addRule(rule('22', 'fleet'));
    setAnswer('recovery.lockdown', { status: 'unknown', reason: 'no answer' });
    finishJob('fix_check', { change: { type: 'role', tag: 'firewall' } });
    check();
    expect(read('firewall_rules').differences).toEqual(
      expect.arrayContaining([expect.objectContaining({ actual: expect.stringContaining('port 22 ') })]),
    );
  });

  it('expects the rules for public SSH no more after a lockdown, nor what was loaded for them', () => {
    const audit = valueOf<{ rules: { to_port: string }[] }>('firewall.ufw_rules');
    const loaded = valueOf<Record<string, { rules: string[] }>>('firewall.ufw_loaded');
    set('firewall.ufw_rules', {
      ...audit,
      rules: audit.rules.filter(({ to_port }) => !['22', '5822'].includes(to_port)),
    });
    for (const family of Object.values(loaded)) {
      family.rules = family.rules.filter((text) => !/--dport (22|5822) -j ACCEPT/.test(text));
    }
    set('recovery.lockdown', { ...valueOf<object>('recovery.lockdown'), locked_down: true });
    finishJob('lock_down_machine');
    check();
    expect(read('firewall_rules').differences).toEqual([]);
  });

  describe('after a lockdown of the Fleet host by the installer, which is no job', () => {
    type Rules = { rules: { to_port: string; interface_in: string | null }[] };
    const isOfSsh = ({ to_port }: { to_port: string }) => ['22', '5822'].includes(to_port);
    const takeRules = (isTaken: (rule: Rules['rules'][number]) => boolean, loadedText: RegExp) => {
      const answer = valueOf<Rules>('firewall.ufw_rules');
      set('firewall.ufw_rules', { ...answer, rules: answer.rules.filter((entry) => !isTaken(entry)) });
      for (const family of Object.values(valueOf<Record<string, { rules: string[] }>>('firewall.ufw_loaded')))
        family.rules = family.rules.filter((text) => !loadedText.test(text));
    };
    const closeSsh = () => takeRules(isOfSsh, /--dport (22|5822) -j ACCEPT/);
    const mark = (isLocked: boolean) =>
      set('recovery.lockdown', { ...valueOf<object>('recovery.lockdown'), locked_down: isLocked });
    const gone = () => read('firewall_rules').differences.filter(({ actual }) => actual === null);
    beforeEach(() => {
      database.update(machine).set({ isCentral: true }).run();
      mark(false);
      check();
      acceptAll();
    });

    it('expects its rules for public SSH no more, and says so when one comes back', () => {
      closeSsh();
      mark(true);
      check();
      expect(read('firewall_rules').differences).toEqual([]);
      addRule(rule('22', 'fleet'));
      check();
      expect(read('firewall_rules').differences.some(({ actual }) => actual?.includes('port 22 '))).toBe(true);
    });

    it('ends what an earlier version found', () => {
      closeSsh();
      check();
      expect(gone()).toHaveLength(8);
      mark(true);
      check();
      expect(read('firewall_rules').differences).toEqual([]);
    });

    it('misses them without the mark, without an answer about it, and on any other machine', () => {
      closeSsh();
      check();
      expect(gone()).toHaveLength(8);
      setAnswer('recovery.lockdown', { status: 'unknown', reason: 'no answer' });
      check();
      expect(gone()).toHaveLength(8);
      database.update(machine).set({ isCentral: false }).run();
      set('recovery.lockdown', { locked_down: true, confirmed_at: null, restore_goes_back_to: null });
      check();
      expect(gone()).toHaveLength(8);
    });

    it('finds a web rule that is gone, also when SSH is set to that port', () => {
      const webRole = database.select().from(role).where(eq(role.code, 'app')).get();
      database.update(machine).set({ primaryRoleId: webRole?.id }).run();
      addRule(rule('443', 'fleet'));
      check();
      acceptAll();
      takeRules(({ to_port }) => to_port === '443', /--dport 443 -j ACCEPT/);
      set('ssh.settings', { ...valueOf<object>('ssh.settings'), port: [443] });
      mark(true);
      check();
      expect(gone().some(({ expected }) => expected?.includes('allow in tcp to anywhere port 443 '))).toBe(true);
    });

    it('still finds every other rule that is gone or new', () => {
      closeSsh();
      takeRules((entry) => entry.interface_in !== null, /-i tailscale0/);
      addRule(rule('4444', 'fleet'));
      mark(true);
      check();
      expect(gone().length).toBeGreaterThan(0);
      expect(gone().every(({ expected }) => !/port (22|5822) |--dport (22|5822) /.test(expected ?? ''))).toBe(true);
      expect(read('firewall_rules').differences.some(({ actual }) => actual?.includes('4444'))).toBe(true);
    });
  });

  it.each(['hostname', 'sshd'])('takes no rule for the work of a fix with the role %s', (tag) => {
    addRule(rule('4444', 'fleet'));
    finishJob('fix_check', { change: { type: 'role', tag } });
    check();
    expect(read('firewall_rules').state).toBe('changed');
  });

  it('finds a rule of Fleet that was made without a job, and one that is gone', () => {
    addRule(rule('8443', 'fleet owner'));
    check();
    expect(read('firewall_rules').state).toBe('changed');
    acceptAll();
    const answer = valueOf<{ rules: object[] }>('firewall.ufw_rules');
    set('firewall.ufw_rules', { ...answer, rules: answer.rules.slice(0, -1) });
    check();
    expect(read('firewall_rules').differences).toEqual(
      expect.arrayContaining([expect.objectContaining({ actual: null, severity: 'critical' })]),
    );
    acceptAll();
    check();
    expect(read('firewall_rules').state).toBe('ok');
  });

  it('never calls an address closed that nobody could try', () => {
    outside.notChecked.push('Not tried from outside: IPv6 2001:db8::7');
    check();
    expect(read('ssh_public_ports')).toMatchObject({ state: 'not_checked', isUnknownTooLong: false });
    outside = { answers: [], problems: ['app01 could not look'], notChecked: [] };
    check();
    expect(read('ssh_public_ports').state).toBe('unknown');
  });

  it('finds an open port from outside also when the login fails', () => {
    outside.answers = [{ address: '192.0.2.7', family: 'ipv4', port: 22, answer: 'open', isSsh: true }];
    check({ problem: 'no response in time' });
    expect(read('ssh_public_ports')).toMatchObject({ state: 'changed', severity: 'critical' });
    expect(messages()).toHaveLength(1);
  });

  it('says it again when a port that was only in use answers from outside', () => {
    set('exposure.listening', [
      ...valueOf<object[]>('exposure.listening'),
      {
        protocol: 'tcp',
        address: '0.0.0.0',
        interface: null,
        port: 9000,
        scope: 'any',
        processes: [{ program: 'nc' }],
      },
    ]);
    check();
    expect(messages()).toHaveLength(1);
    outside.answers.push({ address: '192.0.2.7', family: 'ipv4', port: 9000, answer: 'open', isSsh: false });
    check();
    expect(messages()).toHaveLength(2);
    expect(read('exposure_from_outside').state).toBe('changed');
  });

  const ipv6 = '2001:db8::7';
  const addIpv6 = () =>
    database
      .insert(machineAddress)
      .values({
        machineId,
        address: ipv6,
        family: 'ipv6',
        scope: 'public',
        source: 'detected',
        firstSeenAt: new Date(),
      })
      .run();
  const answerOpen = (address: string, port: number, isSsh = false): OutsideLook['answers'][number] => ({
    address,
    port,
    isSsh,
    answer: 'open',
    family: address.includes(':') ? 'ipv6' : 'ipv4',
  });
  const quick: CheckKey[] = ['ssh_public_ports', 'firewall_on'];
  const addLoadedRule = (text: string) =>
    valueOf<{ ipv4: { rules: string[] } }>('firewall.ufw_loaded').ipv4.rules.push(text);
  const addListening = (port: number, program: string, executable: string) =>
    set('exposure.listening', [
      ...valueOf<object[]>('exposure.listening'),
      {
        protocol: 'tcp',
        address: '0.0.0.0',
        interface: null,
        port,
        scope: 'any',
        processes: [{ program, executable, user: 'www-data', unit: null }],
      },
    ]);

  it.each(['set_up_machine', 'lock_down_machine', 'change_firewall', 'fix_check'] as const)(
    'does not end an open finding because the job %s ran',
    (type) => {
      addLoadedRule('-A ufw-user-input -s 198.51.100.9/32 -j ACCEPT');
      addRule(rule('4444', 'fleet'));
      check();
      const before = read('firewall_rules').differences.map(({ id }) => id);
      expect(before.length).toBeGreaterThan(1);
      finishJob(type);
      check();
      expect(read('firewall_rules').differences.map(({ id }) => id)).toEqual(before);
      expect(messages()).toHaveLength(1);
    },
  );

  it('takes nothing for the work of a job that failed', () => {
    finishJob('change_firewall');
    database.update(job).set({ status: 'failed' }).run();
    addRule(rule('4444', 'fleet'));
    check();
    expect(read('firewall_rules').state).toBe('changed');
  });

  it('keeps an open port open when nobody can look any more', () => {
    addIpv6();
    outside.answers.push(answerOpen(ipv6, 22, true));
    check();
    outside = { ...structuredClone(lookedAt), notChecked: [`Not tried from outside: ${ipv6}`] };
    check();
    expect(read('ssh_public_ports').differences).toHaveLength(1);
    expect(
      database
        .select()
        .from(checkResult)
        .all()
        .find(({ checkKey }) => checkKey === 'ssh_public_ports')?.status,
    ).toBe('changed');
    expect(readMonitoring(database, { machineId, now }).get(machineId)?.reasons.join()).toContain('Critical finding');
    expect(listFindings(database, now).map(({ severity }) => severity)).toContain('critical');
    outside.answers.push({ ...answerOpen(ipv6, 22), answer: 'silent' });
    outside.notChecked = [];
    check();
    expect(read('ssh_public_ports').state).toBe('ok');
    expect(messages()).toHaveLength(1);
  });

  it('keeps an accepted port accepted when nobody looked for a while', () => {
    addIpv6();
    const answer = answerOpen(ipv6, 8080);
    outside.answers.push(answer);
    check();
    acceptAll();
    outside = { ...structuredClone(lookedAt), notChecked: [`Not tried from outside: ${ipv6}`] };
    for (let round = 0; round < 6; round += 1) check();
    outside.answers.push(answer);
    check();
    expect(messages()).toHaveLength(1);
  });

  it('does not end in the quick check what only the full check tried', () => {
    const full = structuredClone(outside);
    full.answers.push(answerOpen('192.0.2.7', 443, true));
    for (let round = 0; round < 3; round += 1) {
      outside = full;
      check();
      outside = structuredClone(lookedAt);
      check({ keys: quick });
      expect(read('ssh_public_ports').state).toBe('changed');
    }
    expect(messages()).toHaveLength(1);
    expect(listPortsThatAnswered(database, machineId)).toEqual([443]);
  });

  it('finds a rule in every chain of UFW', () => {
    addLoadedRule('-A ufw-before-input -s 198.51.100.9/32 -j ACCEPT');
    check();
    expect(read('firewall_rules')).toMatchObject({ state: 'changed', severity: 'critical' });
    expect(messages()).toHaveLength(1);
  });

  it('says nothing about Pulse on a machine that never had it, also when the login fails', () => {
    check({ problem: 'no response in time' });
    expect(readMachineChecks(database, machineId, now).checks.map(({ key }) => key)).not.toContain(
      'services_pulse_agent',
    );
  });

  describe('its updates', () => {
    // Before the hooks have run there is no `now` yet.
    const days = (count: number) => new Date(Date.parse('2026-12-30T12:00:00Z') - count * 24 * hour);
    const waitingFor = (name: string, count: number, isSecurity = true) => ({
      name,
      isSecurity,
      installed: '1',
      available: '2',
      firstSeenAt: days(count).toISOString(),
    });
    /** As the reader of the updates saves it before the checks run. */
    const saveUpdates = (values: Partial<typeof updateState.$inferInsert>) => {
      database
        .update(machine)
        .set({ createdAt: days(100) })
        .run();
      const row = {
        machineId,
        securityCount: 0,
        otherCount: 0,
        packages: [],
        restartNeeded: false,
        listsRefreshedAt: now,
        lastAutoSuccessAt: now,
        checkedAt: now,
        ...values,
      };
      database.insert(updateState).values(row).onConflictDoUpdate({ target: updateState.machineId, set: row }).run();
      set('updates.waiting', []);
      set('updates.restart', { needed: false, reasons: [], since: null });
      set('services.automatic_updates', {
        turned_on: true,
        units: { 'apt-daily-upgrade.timer': { running: true, starts_at_boot: true, active_state: 'active' } },
      });
      check();
    };
    const stateOf = (key: CheckKey) => {
      const { state, severity, differences } = read(key);
      return differences.length > 0 ? `${state} ${severity} ${differences[0]?.actual}` : state;
    };

    it.each<[string, Partial<typeof updateState.$inferInsert>, CheckKey, string]>([
      [
        'warns when they should have been installed',
        { packages: [waitingFor('curl', 3)] },
        'updates_security',
        'changed warning Security updates wait for over 2 days',
      ],
      ['does not count Docker as late', { packages: [waitingFor('docker-ce', 3)] }, 'updates_security', 'ok'],
      [
        'does not count a held package as late',
        { packages: [waitingFor('curl', 3)], heldPackages: ['curl'] },
        'updates_security',
        'ok',
      ],
      [
        'says that the lists are old',
        { listsRefreshedAt: new Date('2026-12-20T00:00:00Z') },
        'updates_security',
        'unknown',
      ],
      [
        'warns when no run is known',
        { lastAutoSuccessAt: null },
        'updates_automatic',
        'changed warning Automatic updates have not worked for 3 days',
      ],
      [
        'warns about a restart that waits',
        { restartNeeded: true, restartNeededSince: new Date('2026-12-20T00:00:00Z') },
        'updates_restart',
        'changed warning Restart needed for over 7 days',
      ],
    ])('%s, with no message of its own', (_, values, key, expected) => {
      saveUpdates(values);
      expect(stateOf(key)).toBe(expected);
      expect(messages()).toHaveLength(0);
    });

    it('warns about an installation that was cut off', () => {
      set('updates.unfinished', { is_cut_off: true, packages: ['ufw'] });
      saveUpdates({});
      expect(stateOf('updates_security')).toBe('changed warning An installation of packages was cut off');
      expect(read('updates_security').differences[0]?.meaning).toContain(
        '"Install all updates" finishes it. Not finished: ufw',
      );
      database.update(machine).set({ isCentral: true }).run();
      check();
      expect(read('updates_security').differences[0]?.meaning).toContain('sudo dpkg --configure -a');
      set('updates.unfinished', { is_cut_off: false, packages: [] });
      check();
      expect(stateOf('updates_security')).toBe('ok');
    });

    it('sends a message only for what is critical', () => {
      saveUpdates({ packages: [waitingFor('curl', 31)] });
      expect(stateOf('updates_security')).toContain('changed critical');
      expect(messages()).toHaveLength(1);
      saveUpdates({ packages: [waitingFor('curl', 32)] });
      expect(messages()).toHaveLength(1);
    });

    it('says the same as the page Updates', () => {
      saveUpdates({ packages: [waitingFor('curl', 3)], lastAutoSuccessAt: null, supportEnds: '2026-01-31' });
      const [row] = listMachineUpdates(database, settings, now).machines;
      const found = readMachineChecks(database, machineId, now)
        .checks.filter(({ key }) => key.startsWith('updates_'))
        .flatMap(({ differences }) => differences.map(({ actual }) => actual));
      expect(new Set(found)).toEqual(new Set(row?.reasons));
      expect(found).toHaveLength(3);
    });
  });

  describe('when what a finding is about is not there any more', () => {
    const notInstalled = { status: 'unknown', reason: 'not installed' };
    const ufw = ['firewall.ufw_loaded', 'firewall.ufw_settings', 'firewall.ufw_rules', 'firewall.docker_rules'];
    const docker = ['services.docker', 'exposure.container_ports'];
    const takeAway = (names: string[]) => names.forEach((name) => setAnswer(name, notInstalled));
    const forgetPart = (names: string[]) =>
      names.forEach((name) => {
        const { parts, part } = place(name);
        delete parts[part];
      });
    const ended = () =>
      listEvents(database, machineId)
        .map(({ message }) => message)
        .filter((message) => /^(As expected again|No longer checked)/.test(message));
    const change = <Value extends object>(name: string, values: Partial<Value>) =>
      set(name, { ...valueOf<Value>(name), ...values });
    const has = (key: CheckKey) =>
      readMachineChecks(database, machineId, now).checks.some((found) => found.key === key);
    const daysAgo = (count: number) => new Date(now.getTime() - count * 24 * hour);
    const saveUpdates = (values: Partial<typeof updateState.$inferInsert>) => {
      const row = { machineId, packages: [], restartNeeded: false, listsRefreshedAt: now, checkedAt: now, ...values };
      database.insert(updateState).values(row).onConflictDoUpdate({ target: updateState.machineId, set: row }).run();
    };
    const becomeNode = () => {
      const node = database.select().from(role).where(eq(role.code, 'pve')).get();
      database
        .update(machine)
        .set({ primaryRoleId: node?.id ?? null })
        .run();
    };
    const nodeFirewall = (values: object) =>
      set('proxmox.firewall', {
        is_on: true,
        policy_in: 'DROP',
        policy_out: 'ACCEPT',
        rules: [],
        guests: [],
        ...values,
      });

    const breakDefaults = () =>
      change('firewall.ufw_settings', { default_policies: { incoming: 'allow', outgoing: 'allow', routed: 'deny' } });

    const cases: [CheckKey, string, string[], () => void][] = [
      ['firewall_defaults', 'UFW', ufw, () => breakDefaults()],
      ['firewall_rules', 'UFW', ufw, () => addRule(rule('8080'))],
      ['firewall_docker_rules', 'UFW', ufw, () => dockerRules({ in_file: [], loaded: [] })],
      ['firewall_docker_rules', 'Docker', docker, () => dockerRules({ in_file: [], loaded: [] })],
      [
        'exposure_containers',
        'Docker',
        docker,
        () =>
          set('exposure.container_ports', {
            containers: [
              {
                scope: 'any',
                protocol: 'tcp',
                port: 8088,
                container_port: 80,
                container: 'web',
                image: 'nginx',
                address: '0.0.0.0',
              },
            ],
            services: [],
          }),
      ],
      [
        'updates_security',
        'what reads the packages',
        ['updates.waiting'],
        () => {
          set('updates.waiting', []);
          const firstSeenAt = daysAgo(31).toISOString();
          saveUpdates({ packages: [{ name: 'curl', isSecurity: true, installed: '1', available: '2', firstSeenAt }] });
        },
      ],
      [
        'updates_restart',
        'what says it',
        ['updates.restart'],
        () => {
          set('updates.restart', { needed: true, reasons: [], since: null });
          saveUpdates({ restartNeeded: true, restartNeededSince: daysAgo(8) });
        },
      ],
      [
        'firewall_on',
        'the firewall of the node',
        ['proxmox.firewall'],
        () => {
          becomeNode();
          nodeFirewall({ is_on: false });
        },
      ],
      [
        'firewall_defaults',
        'the firewall of the node',
        ['proxmox.firewall'],
        () => {
          becomeNode();
          nodeFirewall({ policy_in: 'ACCEPT' });
        },
      ],
    ];
    const dockerRules = (values: object) => {
      const both = valueOf<{ ipv4: object }>('firewall.docker_rules');
      change('firewall.docker_rules', { ipv4: { ...both.ipv4, ...values } });
    };

    it.each(
      cases.flatMap(([key, what, names, breakIt]) =>
        [
          { how: 'without', remove: takeAway },
          { how: 'when fleet-audit does not know', remove: forgetPart },
        ].map((way) => ({ key, what, names, breakIt, ...way })),
      ),
    )('keeps the finding of $key open and is unknown, $how $what', ({ key, names, breakIt, remove }) => {
      breakIt();
      check();
      const found = read(key);
      expect(found.state).toBe('changed');
      expect(found.differences).not.toEqual([]);
      const before = structuredClone(sections);

      remove(names);
      check();
      expect(read(key)).toMatchObject({ state: 'unknown', isUnknownTooLong: false, differences: found.differences });
      const told = messages().length;
      for (let round = 0; round < 5; round += 1) check();
      expect(read(key)).toMatchObject({ isUnknownTooLong: true, differences: found.differences });
      expect(messages()).toHaveLength(told);
      // Another check may say that something else of it is right again.
      expect(ended().filter((message) => message.includes(found.title))).toEqual([]);

      // Back as it was, it is the same finding and no news.
      sections = before;
      check();
      expect(read(key)).toMatchObject({ state: 'changed', differences: found.differences });
      expect(messages()).toHaveLength(told);
    });

    it('lets the owner end such a finding, and is silent then about what another check says', () => {
      addRule(rule('8080'));
      check();
      takeAway(ufw);
      check();
      expect(read('firewall_on').differences).toMatchObject([{ actual: 'UFW is not installed' }]);
      expect(accept('firewall_rules')).toEqual({ ok: true });
      check();
      expect(has('firewall_rules')).toBe(false);
      expect(has('firewall_defaults')).toBe(false);
      expect(has('firewall_on')).toBe(true);
      expect(ended()).toEqual([]);
    });

    it('expects nothing of what was accepted only because it was gone', () => {
      breakDefaults();
      check();
      const before = structuredClone(sections);
      takeAway(ufw);
      check();
      expect(accept('firewall_defaults')).toEqual({ ok: true });
      expect(has('firewall_defaults')).toBe(false);
      const told = messages().length;
      check();
      expect(messages()).toHaveLength(told);
      sections = before;
      check();
      expect(read('firewall_defaults')).toMatchObject({ state: 'changed', severity: 'critical' });
      expect(messages()).toHaveLength(told + 1);
    });

    it('still looks at the loaded rules when only the unit of UFW is gone', () => {
      check();
      takeAway(['firewall.ufw_settings']);
      valueOf<{ ipv4: { policies: { input: string } } }>('firewall.ufw_loaded').ipv4.policies.input = 'ACCEPT';
      check();
      expect(read('firewall_defaults').differences).toMatchObject([{ actual: 'IPv4, loaded now: ACCEPT' }]);
      expect(messages()).toHaveLength(1);
    });

    it('keeps SSH that is open over IPv6 at home when the address is hidden', () => {
      database.update(machine).set({ hosting: 'home' }).run();
      const address = '2001:db8::7';
      const seen = { firstSeenAt: new Date(), lastSeenAt: new Date() };
      database
        .insert(machineAddress)
        .values({ machineId, address, family: 'ipv6', scope: 'public', source: 'detected', ...seen })
        .run();
      set('firewall.ssh_openings', [{ family: 'ipv6', rule: '-A INPUT -j ACCEPT', source: null, ports: [5822] }]);
      check();
      const { differences } = read('ssh_public_ports');
      expect(differences).toHaveLength(1);
      database.delete(machineAddress).where(eq(machineAddress.address, address)).run();
      check();
      expect(read('ssh_public_ports').differences).toEqual(differences);
      set('firewall.ssh_openings', []);
      check();
      expect(read('ssh_public_ports').differences).toEqual([]);
    });

    it('keeps the day on which the key for Tailscale expires while the machine is not connected', () => {
      change('tailscale.connection', { key_expires_at: daysAgo(-3).toISOString() });
      check();
      const { differences } = read('tailscale_key');
      expect(differences).toHaveLength(1);
      change('tailscale.connection', { key_expires_at: null, connected: false });
      check();
      expect(read('tailscale_key').differences).toEqual(differences);
      change('tailscale.connection', { connected: true });
      check();
      expect(read('tailscale_key').state).toBe('ok');
    });

    it('is silent at once about Docker and UFW where nothing was open, because other checks say that they are gone', () => {
      check();
      takeAway([...ufw, ...docker]);
      check();
      const left = readMachineChecks(database, machineId, now).checks.filter(({ state }) => state === 'unknown');
      expect(left).toEqual([]);
      expect(read('firewall_on').state).toBe('changed');
      expect(read('services_docker').differences).toMatchObject([{ actual: 'Not installed any more' }]);
    });

    it('goes away after 90 days where nothing was open, and never while something is', () => {
      set('updates.waiting', []);
      saveUpdates({});
      becomeNode();
      nodeFirewall({ policy_in: 'ACCEPT' });
      check();
      takeAway(['updates.waiting', 'proxmox.firewall']);
      check();
      now = new Date(now.getTime() + 89 * 24 * hour);
      check();
      expect(read('updates_security').state).toBe('unknown');
      now = new Date(now.getTime() + 2 * 24 * hour);
      check();
      expect(has('updates_security')).toBe(false);
      expect(has('firewall_on')).toBe(false);
      expect(read('firewall_defaults').differences).toHaveLength(1);
    });

    it('applies nothing to a machine that never had it', () => {
      database.delete(checkResult).run();
      takeAway([...docker, 'updates.waiting', 'updates.restart']);
      check();
      for (const key of [
        'services_docker',
        'exposure_containers',
        'firewall_docker_rules',
        'updates_security',
        'updates_restart',
      ] as const) {
        expect(has(key)).toBe(false);
      }
    });

    it.each([
      [
        'its own option for the start',
        'ssh_logins',
        ['ssh.start'],
        () => change('ssh.start', { options: '-f /root/other' }),
      ],
      ['what Docker uses while UFW is off', 'firewall_docker_rules', [], () => dockerRules({ used_by_docker: false })],
    ] as const)('keeps a finding about %s that nobody could look at again', (_, key, names, breakIt) => {
      breakIt();
      check();
      const found = read(key);
      expect(found.differences).toHaveLength(1);
      takeAway([...names]);
      if (names.length === 0) {
        valueOf<{ ipv4: { active: boolean } }>('firewall.ufw_loaded').ipv4.active = false;
        dockerRules({ used_by_docker: true });
      }
      check();
      expect(read(key)).toMatchObject({ state: 'changed', differences: found.differences });
    });

    it('keeps a name that points elsewhere while nobody knows the address of the machine', () => {
      const target = database.select().from(machine).get();
      if (!target) throw new Error('No machine');
      const subject = readSubject(database, settings, {
        machine: target,
        audit: { problem: 'no answer' },
        outside,
        now,
      });
      const judge = (address: string | null) => {
        const record = { type: 'A', content: '192.0.2.7', outside: null } as Subject['records'][number]['record'];
        const found = judges.dns_names({ ...subject, records: [{ record, name: 'atlas.example.dev', address }] });
        if (!found || 'notThere' in found) throw new Error('The check does not apply');
        return found;
      };
      const before = compare('dns_names', judge('192.0.2.8'), { expected: null, open: [], now }).differences;
      expect(before).toHaveLength(1);
      expect(compare('dns_names', judge(null), { expected: null, open: before, now }).differences).toEqual(before);
      expect(compare('dns_names', judge('192.0.2.7'), { expected: null, open: before, now }).differences).toEqual([]);
    });

    it('takes a default that was loaded for right only when UFW is on again', () => {
      const loaded = valueOf<{ ipv4: { active: boolean; policies: { input: string } } }>('firewall.ufw_loaded').ipv4;
      loaded.policies.input = 'ACCEPT';
      check();
      loaded.active = false;
      check();
      expect(read('firewall_defaults').differences).toHaveLength(1);
      loaded.policies.input = 'DROP';
      loaded.active = true;
      check();
      expect(read('firewall_defaults').state).toBe('ok');
    });

    it('does not take a program for removed that fleet-audit does not look for', () => {
      check();
      forgetPart(['services.docker', 'services.time_sync', 'tailscale.service']);
      check();
      for (const key of ['services_docker', 'services_clock', 'tailscale_connected'] as const) {
        expect(read(key)).toMatchObject({ state: 'unknown', differences: [] });
      }
    });

    it('keeps the end of support while the machine does not say its system, and ends it with an event for another one', () => {
      saveUpdates({ supportEnds: '2026-01-31' });
      check();
      const { differences } = read('updates_support');
      expect(differences).toHaveLength(1);
      const system = valueOf<object>('system.operating_system');
      const withoutSystem = [
        () => takeAway(['system.operating_system']),
        () => set('system.operating_system', { ...system, version_id: null }),
      ];
      for (const hide of withoutSystem) {
        hide();
        saveUpdates({ supportEnds: null });
        check();
        expect(read('updates_support')).toMatchObject({ state: 'unknown', differences });
      }
      set('system.operating_system', system);
      check();
      expect(has('updates_support')).toBe(false);
      expect(ended()).toEqual([
        expect.stringMatching(/^No longer checked\. Found before: .*No security updates since/),
      ]);
    });
  });

  it('believes no program that only has the name of the one of Docker', () => {
    addListening(4444, 'docker-proxy', '/tmp/docker-proxy');
    check();
    expect(open()).toContain('exposure_programs');
  });

  it('keeps the list of findings short when the machine never gives a whole answer', () => {
    for (let round = 0; round < 4; round += 1) {
      setAnswer('accounts.login_users', {
        status: 'partial',
        problems: ['a broken line'],
        value: Array.from({ length: 1000 }, (_, index) => ({
          name: `user${round}-${index}`,
          user_id: 2000 + index,
          group_id: 1,
          home: '/',
          shell: '/bin/bash',
          password: 'set',
        })),
      });
      check();
    }
    expect(read('accounts_logins').differences.length).toBeLessThan(510);
    expect(messages().length).toBeLessThanOrEqual(2);
  });

  it('tells one change once, also when the quick check sees a part of it first', () => {
    addRule(rule('22'));
    set('firewall.ssh_openings', [
      { family: 'ipv4', rule: '-A ufw-user-input -p tcp --dport 22 -j ACCEPT', source: null, ports: [22] },
    ]);
    check({ keys: quick });
    expect(messages()).toHaveLength(1);
    check();
    expect(open()).toEqual(expect.arrayContaining(['ssh_public_ports', 'firewall_rules']));
    expect(messages()).toHaveLength(1);
  });

  it('tells about SSH on a public port also while the firewall is off', () => {
    valueOf<{ ipv4: { active: boolean } }>('firewall.ufw_loaded').ipv4.active = false;
    check({ keys: quick });
    expect(messages()).toHaveLength(1);
    outside.answers.push(answerOpen('192.0.2.7', 443));
    check();
    expect(read('exposure_from_outside').state).toBe('changed');
    expect(messages()).toHaveLength(1);
    outside.answers.push(answerOpen('192.0.2.7', 2222, true));
    check();
    expect(messages()).toHaveLength(2);
  });

  /** A machine of which nobody can tell whether public SSH is or was closed. */
  const hidePublicSsh = () => {
    setAnswer('firewall.ssh_openings', { status: 'unknown', reason: 'no answer' });
    outside.answers = [];
    database.delete(checkResult).run();
    database.delete(snapshot).run();
  };
  it.each([
    ['its own server on port 22', true, {}, [22, 5822], 'run install.sh with --lockdown'],
    ['its own server on port 22', false, {}, [22, 5822], "use Close public SSH on the machine's page"],
    ['its own server on another port', false, { port: 2222 }, [2222, 5822], 'is set to listen on this port too'],
    ['a port that is not in its settings', true, {}, [2222, 5822], 'An SSH server that Fleet did not set up'],
    [
      'another program on a port in its settings',
      true,
      { processes: [{ program: 'dropbear', executable: '/usr/sbin/dropbear', user: 'root', unit: null }] },
      [22, 5822],
      'An SSH server that Fleet did not set up',
    ],
  ])('says which SSH server listens: %s (Fleet host: %s)', (_, isCentral, entry, port, text) => {
    database.update(machine).set({ isCentral }).run();
    const [first] = valueOf<object[]>('ssh.listening');
    set('ssh.settings', { ...valueOf<object>('ssh.settings'), port });
    set('ssh.listening', [...valueOf<object[]>('ssh.listening'), { ...first, port: 22, ...entry }]);
    hidePublicSsh();
    check();
    const finding = database.select().from(checkResult).where(eq(checkResult.checkKey, 'ssh_listening')).get();
    expect(finding?.differences).toMatchObject([
      {
        actual: expect.stringMatching(/^SSH listens on port \d+$/) as string,
        meaning: expect.stringContaining(text) as string,
      },
    ]);
  });

  it.each([
    ['after a lockdown', 'manage', true, 'listens on this port, although public SSH was closed.'],
    ['on a machine that Fleet only monitors', 'monitor', false, 'SSH server also listens on this port.'],
  ] as const)('gives no advice to close public SSH %s', (_, manageLevel, isLockedDown, ending) => {
    database.update(machine).set({ isCentral: false, manageLevel }).run();
    set('recovery.lockdown', { ...valueOf<object>('recovery.lockdown'), locked_down: isLockedDown });
    const [first] = valueOf<object[]>('ssh.listening');
    set('ssh.settings', { ...valueOf<object>('ssh.settings'), port: [22, 5822] });
    set('ssh.listening', [...valueOf<object[]>('ssh.listening'), { ...first, port: 22 }]);
    hidePublicSsh();
    check();
    const finding = database.select().from(checkResult).where(eq(checkResult.checkKey, 'ssh_listening')).get();
    expect(finding?.differences?.[0]?.meaning.endsWith(ending)).toBe(true);
  });

  it('does not accept a port over IPv6 together with the one over IPv4', () => {
    addIpv6();
    outside.answers.push(answerOpen('192.0.2.7', 8080));
    check();
    acceptAll();
    outside.answers.push(answerOpen(ipv6, 8080));
    check();
    expect(read('exposure_from_outside').differences).toMatchObject([
      { actual: expect.stringContaining('IPv6') as string },
    ]);
    expect(messages()).toHaveLength(2);
  });

  it('does not let a name of the machine hide what it is', () => {
    addUser('mal\u202elory');
    check();
    expect(read('accounts_logins').differences[0]?.actual).toContain('mal\ufffdlory (changed for this page');
  });
});

describe('a machine that Fleet made a server of Dokploy', () => {
  const fingerprint = 'SHA256:dokploy';
  const port = (protocol: string, number: number, container = 'dokploy-traefik', image = 'traefik:v3.8.3') => ({
    address: '0.0.0.0',
    container,
    container_port: number,
    image,
    port: number,
    protocol,
    scope: 'any',
  });
  const listensOn = (protocol: string, number: number, programs = ['dockerd']) => ({
    address: '*',
    interface: null,
    port: number,
    processes: programs.map((program) => ({
      executable: `/usr/bin/${program}`,
      program,
      unit: 'docker.service',
      user: 'root',
    })),
    protocol,
    scope: 'any',
  });
  const addKey = (added: string, options: string[] = []) => {
    const files = valueOf<{ user: string; keys: object[] }[]>('ssh.authorized_keys');
    files
      .find(({ user }) => user === 'alex')
      ?.keys.push({ type: 'ssh-ed25519', fingerprint: added, comment: 'dokploy', options });
  };
  const addContainerPorts = (...ports: object[]) => {
    const { containers, services } = valueOf<{ containers: object[]; services: object[] }>('exposure.container_ports');
    set('exposure.container_ports', { containers: [...containers, ...ports], services });
  };
  const addListening = (...entries: object[]) =>
    set('exposure.listening', [...valueOf<object[]>('exposure.listening'), ...entries]);
  const addToDockerGroup = (name: string) => {
    const groups = valueOf<Record<string, string[]>>('accounts.admin_groups');
    set('accounts.admin_groups', { ...groups, docker: [...(groups.docker ?? []), name] });
  };
  const becomeServer = () => {
    addKey(fingerprint);
    addToDockerGroup('alex');
    addContainerPorts(port('tcp', 80), port('tcp', 443), port('udp', 443));
    addListening(listensOn('tcp', 2377), listensOn('tcp', 7946), listensOn('udp', 7946), listensOn('udp', 4789, []));
  };
  const register = () =>
    saveRegistration(database, machineId, {
      serverId: 'server-1',
      address: '100.64.0.9',
      loginKey: `ssh-ed25519 ${fingerprint}`,
    });

  const finishStep = (type: JobType, status: 'succeeded' | 'skipped' = 'succeeded') => {
    finishJob(type);
    const { id: jobId } = database.select().from(job).orderBy(desc(job.finishedAt)).get() ?? { id: '' };
    database.insert(jobStep).values({ jobId, key: 'dokploy', order: 1, status }).run();
  };

  beforeEach(() => {
    set('exposure.container_ports', { containers: [], services: [] });
    set('accounts.admin_groups', { sudo: ['alex'] });
    check({ isSetUp: true });
    acceptAll();
  });

  const setFiles = (files: Record<string, string>) => {
    const answer = valueOf<{ other_files_sha256: object }>('firewall.ufw_rules');
    const hashes = Object.fromEntries(
      Object.entries(files).map(([name, text]) => [name, createHash('sha256').update(text).digest('hex')]),
    );
    set('firewall.ufw_rules', { ...answer, other_files_sha256: { ...answer.other_files_sha256, ...hashes } });
  };
  /** The files of the recording are those of 0.3.0. These are what the roles of this version make of them. */
  const updateFiles = () => {
    const { locked_down: isLocked } = valueOf<{ locked_down: boolean }>('recovery.lockdown');
    setFiles(Object.fromEntries(ownFirewallFiles.map((name) => [name, readOwnFile(name, { isLocked })])));
  };
  const answerOutside = (family: 'ipv4' | 'ipv6', ...ports: number[]) => {
    const address = family === 'ipv4' ? '192.0.2.7' : '2001:db8::7';
    outside.answers.push(
      ...ports.map((number) => ({ address, family, port: number, answer: 'open' as const, isSsh: false })),
    );
  };

  it.each<JobType>(['set_up_machine', 'register_in_dokploy'])(
    'has no finding after the update from 0.3.0, a connected Dokploy and %s',
    (type) => {
      const before = messages();
      becomeServer();
      register();
      if (type === 'set_up_machine') updateFiles();
      answerOutside('ipv4', 80, 443);
      finishStep(type);
      check();
      expect(open()).toEqual([]);
      check();
      expect(open()).toEqual([]);
      expect(messages()).toEqual(before);
    },
  );

  it('still tells of another change in the same files and of another port after that', () => {
    becomeServer();
    register();
    updateFiles();
    setFiles({ 'after.rules': readOwnFile('after.rules').replace('COMMIT', '-A ufw-after-input -j ACCEPT\nCOMMIT') });
    answerOutside('ipv4', 80, 8080);
    finishStep('set_up_machine');
    check();
    expect(open().sort()).toEqual(['exposure_from_outside', 'firewall_rules']);
    expect(read('exposure_from_outside').differences.map(({ found }) => found)).toEqual([
      'Port 8080 responds from outside over IPv4',
    ]);
    expect(read('firewall_rules').differences.map(({ actual }) => actual)).toEqual([
      expect.stringMatching(/^after\.rules: /),
    ]);
    expect(messages().at(-1)?.body).toContain('Someone may have broken in');
    updateFiles();
    check();
    expect(open()).toEqual(['exposure_from_outside']);
  });

  it('keeps a file that the owner rejected a finding until its content is another one', () => {
    database.delete(checkResult).run();
    database.delete(expectedState).run();
    updateFiles();
    check();
    const { review } = read('firewall_rules');
    const line = review?.lines.find(({ text }) => text.startsWith('after.rules: '));
    const marks = { seen: [review?.mark ?? ''], unexpected: [line?.mark ?? ''] };
    const acceptance = { machineId, checkKey: 'firewall_rules', reason: 'x', ...marks } as const;
    expect(acceptCheck(database, acceptance, 'a')).toEqual({ ok: true });
    check();
    expect(open()).toContain('firewall_rules');
    setFiles({ 'after.rules': 'changed' });
    check();
    updateFiles();
    check();
    expect(open()).not.toContain('firewall_rules');
  });

  it('expects the web ports also when the first look at an address comes long after the job', () => {
    becomeServer();
    register();
    finishStep('register_in_dokploy');
    check();
    check();
    answerOutside('ipv6', 80, 443);
    check();
    expect(open()).toEqual([]);
  });

  it.each([
    ['another program has them', () => set('exposure.container_ports', { containers: [], services: [] })],
    ['the machine may not answer there', () => void database.update(machine).set({ hosting: 'home' }).run()],
    ['it was a finding before', () => check()],
  ])('tells of the web ports when %s', (_when, change) => {
    answerOutside('ipv6', 80, 443);
    becomeServer();
    change();
    register();
    finishStep('register_in_dokploy');
    check();
    expect(read('exposure_from_outside').differences).toHaveLength(2);
  });

  it('does not ask about what the setup itself did for Dokploy', () => {
    becomeServer();
    register();
    check({ isSetUp: true });
    const lines = listForeignAccess(database, machineId).map(({ text }) => text);
    expect(lines.filter((text) => text.startsWith('alex') && !text.includes('BBBB'))).toEqual([]);
  });

  it.each<JobType>(['register_in_dokploy', 'set_up_machine'])('expects what the job %s brought', (type) => {
    becomeServer();
    register();
    finishStep(type);
    check();
    expect(open()).toEqual([]);
    check();
    expect(open()).toEqual([]);
  });

  const pinned = `traefik:v3.8.3@sha256:${'1'.repeat(64)}`;
  const withTraefik = (image: string) =>
    set('exposure.container_ports', {
      containers: [80, 443].map((number) => port('tcp', number, 'dokploy-traefik', image)),
      services: [],
    });

  it.each(['traefik', pinned, 'docker.io/library/traefik:v3.9.0'])('expects Traefik from the image %s', (image) => {
    becomeServer();
    register();
    withTraefik(image);
    answerOutside('ipv4', 80, 443);
    finishStep('register_in_dokploy');
    check();
    expect(open()).toEqual([]);
  });

  it.each(['nginx:1.29-alpine', 'mallory/traefik:v3.8.3', 'registry.example.dev/traefik', `sha256:${'1'.repeat(64)}`])(
    'tells when the container of Traefik runs the image %s, also long after the job',
    (image) => {
      becomeServer();
      register();
      finishStep('register_in_dokploy');
      check();
      expect(open()).toEqual([]);
      const before = messages().length;
      withTraefik(image);
      check();
      expect(read('exposure_containers').differences.map(({ actual }) => actual)).toEqual([
        'TCP port 80: container dokploy-traefik, whose image is not known to be Traefik, port 80 inside',
        'TCP port 443: container dokploy-traefik, whose image is not known to be Traefik, port 443 inside',
      ]);
      expect(messages()).toHaveLength(before + 1);
      expect(messages().at(-1)?.body).toContain('Someone may have broken in');
      expect(read('exposure_containers').differences[0]?.meaning.includes('only the ID')).toBe(
        image.startsWith('sha256'),
      );
      // The ports as seen from outside are not expected either when they are first seen now.
      answerOutside('ipv4', 80);
      check();
      expect(read('exposure_from_outside').differences).toHaveLength(1);
    },
  );

  it('expects nothing of a setup that skipped the step', () => {
    becomeServer();
    register();
    finishStep('set_up_machine', 'skipped');
    check();
    expect(open()).toHaveLength(9);
  });

  it('still tells of everything else that came at the same time', () => {
    becomeServer();
    addKey('SHA256:stranger');
    addToDockerGroup('mallory');
    addContainerPorts(port('tcp', 8080), port('tcp', 80, 'other'));
    addListening(listensOn('tcp', 4444), listensOn('tcp', 7946, ['nc']));
    register();
    finishStep('register_in_dokploy');
    check();
    expect(
      ['ssh_keys', 'accounts_sudo', 'exposure_containers', 'exposure_programs'].map((key) =>
        read(key as CheckKey).differences.map(({ actual }) => actual),
      ),
    ).toEqual([
      ['alex: ssh-ed25519 SHA256:stranger'],
      ['mallory is in the group docker'],
      ['TCP port 8080: container dokploy-traefik, port 8080 inside', 'TCP port 80: container other, port 80 inside'],
      ['TCP port 4444: /usr/bin/dockerd', 'TCP port 7946: /usr/bin/nc'],
    ]);
  });

  it('expects nothing without such a job, and nothing that was a finding before it', () => {
    becomeServer();
    check();
    const found = open();
    expect(found).toHaveLength(9);
    register();
    finishStep('register_in_dokploy');
    check();
    expect(open()).toEqual(found);
  });

  it('leaves alone what was expected and is gone at the moment', () => {
    addContainerPorts(port('tcp', 9000, 'site'));
    check();
    acceptAll();
    set('exposure.container_ports', { containers: [], services: [] });
    becomeServer();
    register();
    finishStep('register_in_dokploy');
    check();
    addContainerPorts(port('tcp', 9000, 'site'));
    check();
    expect(open()).toEqual([]);
  });
});

describe('what a setup found beside its own work', () => {
  const sudoFile = '/etc/sudoers.d/90-cloud-init-users';
  const fingerprint = 'SHA256:of-the-provider';
  /** As cloud-init makes the default user of a provider. */
  const addUbuntu = () => {
    addUser('ubuntu');
    set('accounts.sudo_rules', [
      ...valueOf<object[]>('accounts.sudo_rules'),
      { file: sudoFile, text: 'ubuntu ALL=(ALL) NOPASSWD:ALL', without_password: true },
    ]);
    set('ssh.authorized_keys', [
      ...valueOf<object[]>('ssh.authorized_keys'),
      {
        user: 'ubuntu',
        path: '/home/ubuntu/.ssh/authorized_keys',
        keys: [{ type: 'ssh-ed25519', fingerprint, comment: 'x', options: [] }],
        invalid_lines: [],
      },
    ]);
  };
  const keys = ['accounts_logins', 'accounts_sudo', 'ssh_keys'] as const;
  const ofUbuntu = (key: CheckKey) => read(key).review?.lines.filter(({ text }) => text.includes('ubuntu')) ?? [];
  const save = (key: CheckKey, unexpected: string[] = []) =>
    acceptCheck(
      database,
      { machineId, checkKey: key, reason: 'I looked', seen: [read(key).review?.mark ?? ''], unexpected },
      'alex@example.dev',
    );
  const tasks = () => readMonitoring(database, { machineId }).get(machineId);

  it('asks for nothing when there is only the work of Fleet and of the system', () => {
    set(
      'ssh.authorized_keys',
      valueOf<{ user: string }[]>('ssh.authorized_keys').filter(({ user }) => user !== 'root' && user !== 'alex'),
    );
    check({ isSetUp: true });
    for (const key of keys) expect(read(key)).toMatchObject({ state: 'ok', review: null });
  });

  it('is named with where it comes from, and is not "as expected" before the owner looked', () => {
    addUbuntu();
    check({ isSetUp: true });
    check();
    for (const key of keys) {
      expect(read(key)).toMatchObject({ state: 'not_reviewed', review: { isAfterSetup: true } });
      expect(ofUbuntu(key)).toHaveLength(1);
      expect(ofUbuntu(key)[0]?.hint).toContain('created the user ubuntu');
      expect(ofUbuntu(key)[0]?.hint).toContain('become root without a password');
    }
    // A later change is told all the same.
    expect(messages()).toEqual([]);
    addUser('mallory');
    check();
    expect(messages()).toHaveLength(1);
    expect(
      read('accounts_logins')
        .review?.lines.map(({ text }) => text)
        .join(),
    ).not.toContain('mallory');
  });

  it('is a reason on the dashboard, and changes no status', () => {
    addUbuntu();
    check({ isSetUp: true });
    const before = tasks();
    expect(before?.reasons).toContain('3 lists to review');
    for (const key of keys) expect(save(key)).toEqual({ ok: true });
    expect(tasks()?.reasons.join()).not.toContain('to review');
    expect(tasks()?.status).toBe(before?.status);
    check();
    for (const key of keys) expect(read(key)).toMatchObject({ state: 'ok', accepted: { by: 'owner' } });
  });

  it('still waits for the owner after another finding of the list was accepted, also from a setup by 0.3.0', () => {
    addUbuntu();
    check({ isSetUp: true });
    const row = database.select().from(expectedState).where(eq(expectedState.checkKey, 'accounts_logins')).get();
    recordEvent(database, { machineId, type: 'machine_set_up', message: 'The setup has finished', actor: 'fleet' });
    // 0.3.0 did not mark them.
    const expected = JSON.parse(JSON.stringify(row?.expected).replaceAll(',"review":"needed"', '')) as JsonValue;
    expect(JSON.stringify(expected)).not.toBe(JSON.stringify(row?.expected));
    database.update(expectedState).set({ expected }).where(eq(expectedState.checkKey, 'accounts_logins')).run();
    expect(ofUbuntu('accounts_logins')).toHaveLength(1);
    addUser('sam');
    check();
    expect(accept('accounts_logins')).toEqual({ ok: true });
    check();
    expect(read('accounts_logins')).toMatchObject({ state: 'not_reviewed', differences: [] });
    expect(read('accounts_logins').review?.lines.map(({ text }) => text)).toEqual([expect.stringContaining('ubuntu')]);
  });

  it('becomes a finding that can be fixed when the owner does not expect it, without a message', () => {
    addUbuntu();
    check({ isSetUp: true });
    const [line] = ofUbuntu('accounts_logins');
    expect(save('accounts_logins', [line?.mark ?? ''])).toEqual({ ok: true });
    const found = { state: 'changed', differences: [{ actual: line?.text, canFix: true }], review: null };
    expect(read('accounts_logins')).toMatchObject(found);
    check();
    expect(read('accounts_logins')).toMatchObject(found);
    expect(messages()).toEqual([]);
    set(
      'accounts.login_users',
      valueOf<{ name: string }[]>('accounts.login_users').map((user) =>
        user.name === 'ubuntu' ? { ...user, password: 'locked' } : user,
      ),
    );
    check();
    const [changed] = read('accounts_logins').differences;
    expect(changed?.meaning).toMatch(/^You said that this is not expected.* This user can log in/);
    removeUser('ubuntu');
    check();
    expect(read('accounts_logins').state).toBe('ok');
  });

  it('calls the login of a setup the initial user, but not the one of Fleet', () => {
    addUbuntu();
    set('ssh.authorized_keys', [
      ...valueOf<object[]>('ssh.authorized_keys'),
      {
        user: 'alex',
        path: '/home/alex/.ssh/other_keys',
        keys: [{ type: 'ssh-ed25519', fingerprint: 'SHA256:other', comment: '', options: [] }],
        invalid_lines: [],
      },
    ]);
    for (const username of ['ubuntu', 'alex'])
      database.insert(sshAccess).values({ machineId, host: '192.0.2.7', port: 22, username, method: 'password' }).run();
    check({ isSetUp: true });
    expect(ofUbuntu('accounts_logins')[0]?.hint).toContain('initial user');
    const ofAlex = read('ssh_keys').review?.lines.find(({ text }) => text.includes('SHA256:other'));
    expect(ofAlex).toBeDefined();
    expect(ofAlex?.hint ?? '').not.toContain('initial user');
  });

  it('is asked about once more when 0.3.0 made the reason for one thing that of the whole list', () => {
    addUbuntu();
    check({ isSetUp: true });
    recordEvent(database, { machineId, type: 'machine_set_up', message: 'The setup has finished', actor: 'fleet' });
    const ofLogins = eq(expectedState.checkKey, 'accounts_logins');
    const row = database.select().from(expectedState).where(ofLogins).get();
    const expected = JSON.parse(JSON.stringify(row?.expected).replaceAll(',"review":"needed"', '')) as JsonValue;
    database.update(expectedState).set({ expected, setBy: 'owner', reason: 'sam is a friend' }).where(ofLogins).run();
    expect(ofUbuntu('accounts_logins')).toHaveLength(1);
    expect(save('accounts_logins')).toEqual({ ok: true });
    expect(read('accounts_logins')).toMatchObject({ state: 'ok', review: null });
  });

  it('still waits for the owner after another job of Fleet on a machine that 0.3.0 set up', () => {
    addUbuntu();
    check({ isSetUp: true });
    recordEvent(database, { machineId, type: 'machine_set_up', message: 'The setup has finished', actor: 'fleet' });
    for (const row of database.select().from(expectedState).all()) {
      const expected = JSON.parse(JSON.stringify(row.expected).replaceAll(',"review":"needed"', '')) as JsonValue;
      database.update(expectedState).set({ expected }).where(eq(expectedState.id, row.id)).run();
    }
    finishJob('set_up_machine');
    check();
    check();
    for (const key of keys) {
      expect(read(key).state).toBe('not_reviewed');
      expect(ofUbuntu(key)).toHaveLength(1);
    }
  });

  it.each([
    ['/etc/sudoers.d/x', 'root , ubuntu ALL=(ALL) NOPASSWD:ALL'],
    ['/etc/sudoers', '%sudo , eve ALL=(ALL) ALL'],
    ['/etc/sudoers', '%sudo ALL=(ALL:ALL) NOPASSWD:ALL'],
    ['/etc/sudoers.d/a: root b', 'mallory ALL=(ALL) NOPASSWD:ALL'],
    ['/etc/sudoers', 'Defaults secure_path="/tmp:/usr/bin"'],
  ])('is named although it looks like a rule of the system: %s: %s', (file, text) => {
    set('accounts.sudo_rules', [...valueOf<object[]>('accounts.sudo_rules'), { file, text, without_password: false }]);
    check({ isSetUp: true });
    expect(read('accounts_sudo').review?.lines.map((line) => line.text)).toEqual([`${file}: ${text}`]);
  });

  it('names root with an empty password', () => {
    set(
      'accounts.login_users',
      valueOf<{ name: string }[]>('accounts.login_users').map((user) =>
        user.name === 'root' ? { ...user, password: 'empty' } : user,
      ),
    );
    check({ isSetUp: true });
    expect(read('accounts_logins').review?.lines).toHaveLength(1);
  });

  it('is named on the page also when a part of the list cannot be read', () => {
    addUbuntu();
    setAnswer('accounts.login_users', {
      status: 'partial',
      value: valueOf('accounts.login_users'),
      problems: ['sss is in nsswitch.conf'],
    });
    check({ isSetUp: true });
    const { checks } = readMachineChecks(database, machineId, now);
    const { toReview, silent } = splitChecks(checks);
    expect(toReview[0]?.checks.map(({ key }) => key)).toContain('accounts_logins');
    expect(silent).not.toEqual([]);
    expect(tasks()?.reasons).toContain(`${toReview[0]?.checks.length} lists to review`);
    const found = listForeignAccess(database, machineId).map(({ text }) => text);
    expect(found).toContainEqual(expect.stringContaining('ubuntu, number'));
    expect(found.join()).not.toContain('alex, number');
  });

  it('stays a finding after a job of Fleet that could have made it', () => {
    addUbuntu();
    check({ isSetUp: true });
    const [line] = ofUbuntu('accounts_sudo');
    expect(save('accounts_sudo', [line?.mark ?? ''])).toEqual({ ok: true });
    finishJob('set_up_machine');
    check();
    check();
    const [finding] = read('accounts_sudo').differences;
    expect(finding).toMatchObject({ actual: line?.text, meaning: expect.stringContaining('You said') as string });
  });

  it('accepts nothing when a line is not in the list, or the list changed meanwhile', () => {
    addUbuntu();
    check({ isSetUp: true });
    const state = () => [database.select().from(expectedState).all(), database.select().from(checkResult).all()];
    const before = state();
    expect(save('accounts_logins', ['0'.repeat(64)])).toMatchObject({ ok: false });
    expect(state()).toEqual(before);
    const mark = read('accounts_logins').review?.mark ?? '';
    removeUser('ubuntu');
    addUser('debian');
    check({ isSetUp: true });
    const changed = state();
    expect(accept('accounts_logins', [mark])).toMatchObject({ ok: false });
    expect(state()).toEqual(changed);
  });

  it('marks a finding as not expected when its line is unticked after its value changed', () => {
    addUbuntu();
    check({ isSetUp: true });
    Object.assign(valueOf<{ name: string }[]>('accounts.login_users').find(({ name }) => name === 'ubuntu') ?? {}, {
      password: 'locked',
    });
    check();
    const rejected = () =>
      database
        .select()
        .from(checkResult)
        .where(eq(checkResult.checkKey, 'accounts_logins'))
        .get()
        ?.differences?.map(({ isRejected, meaning }) => [isRejected, meaning.split(rejectedText).length - 1]);
    expect(rejected()).toEqual([[undefined, 0]]);
    expect(
      save(
        'accounts_logins',
        ofUbuntu('accounts_logins').map(({ mark }) => mark),
      ),
    ).toEqual({ ok: true });
    for (let round = 0; round < 2; round += 1) {
      expect(rejected()).toEqual([[true, 1]]);
      // It is not what the setup found any more.
      expect(read('accounts_logins').title).toBe('A new user can log in');
      expect(read('accounts_logins').differences[0]?.meaning).toContain('Someone may have broken in');
      check();
    }
  });
});

it('lets the owner untick a line of a list that nobody has confirmed', () => {
  addUser('mallory');
  check();
  const { review } = read('accounts_logins');
  const mallory = review?.lines.find(({ text }) => text.includes('mallory'));
  const acceptance = { machineId, checkKey: 'accounts_logins', reason: 'x' } as const;
  const values = { ...acceptance, seen: [review?.mark ?? ''], unexpected: [mallory?.mark ?? ''] };
  expect(acceptCheck(database, values, 'alex@example.dev')).toEqual({ ok: true });
  expect(read('accounts_logins').differences.map(({ actual }) => actual)).toEqual([mallory?.text]);
  check();
  expect(read('accounts_logins').differences.map(({ actual }) => actual)).toEqual([mallory?.text]);
  expect(messages()).toEqual([]);
});

it('has words of its own for a rejected line, and warns again when it changes', () => {
  addUser('mallory');
  check();
  const { review } = read('accounts_logins');
  const mallory = review?.lines.find(({ text }) => text.includes('mallory'));
  const marks = { seen: [review?.mark ?? ''], unexpected: [mallory?.mark ?? ''] };
  const acceptance = { machineId, checkKey: 'accounts_logins', reason: 'I did not add it', ...marks } as const;
  expect(acceptCheck(database, acceptance, 'a')).toEqual({ ok: true });
  const rejectedTitle = 'A user that you said is not expected can log in';
  const lastEvent = database.select().from(event).where(eq(event.type, 'check_accepted')).get()?.message;
  expect(lastEvent).toMatch(
    /^Reviewed: users who can log in\. Not expected: mallory.*\. Expected: .*Reason: I did not add it$/,
  );
  for (let round = 0; round < 2; round += 1) {
    expect(read('accounts_logins').title).toBe(rejectedTitle);
    expect(read('accounts_logins').differences[0]?.meaning).toContain(rejectedText);
    expect(read('accounts_logins').differences[0]?.meaning).not.toContain('broken in');
    check();
  }
  expect(read('accounts_logins').differences[0]?.meaning).toContain('This user can log in');
  expect(listFindings(database, now).map(({ title }) => title)).toContain(rejectedTitle);
  expect(listOpenFindings(database, machineId).map(({ title }) => title)).toContain(rejectedTitle);
  expect(messages()).toEqual([]);
  const setPassword = (password: string) => {
    const users = valueOf<{ name: string }[]>('accounts.login_users');
    Object.assign(users.find(({ name }) => name === 'mallory') ?? {}, { password });
  };
  setPassword('empty');
  for (let round = 0; round < 2; round += 1) {
    check();
    expect(read('accounts_logins').title).toBe('A new user can log in');
    expect(read('accounts_logins').differences[0]?.meaning).toContain('Someone may have broken in');
    expect(messages()).toHaveLength(1);
  }
});

it('lets no job of Fleet make a rejected line expected again', () => {
  check();
  const { review } = read('ssh_keys');
  const line = review?.lines.find(({ text }) => text.startsWith('alex: '));
  const marks = { seen: [review?.mark ?? ''], unexpected: [line?.mark ?? ''] };
  expect(acceptCheck(database, { machineId, checkKey: 'ssh_keys', reason: 'x', ...marks }, 'a')).toEqual({ ok: true });
  const loginKey = line?.text.replace('alex: ', '') ?? '';
  saveRegistration(database, machineId, { serverId: 'server-1', address: '100.64.0.9', loginKey });
  finishJob('set_up_machine');
  const { id: jobId = '' } = database.select().from(job).get() ?? {};
  database.insert(jobStep).values({ jobId, key: 'dokploy', order: 1, status: 'succeeded' }).run();
  check();
  expect(read('ssh_keys').differences.map(({ actual }) => actual)).toEqual([line?.text]);
});

it.each([
  'accounts_logins',
  'ssh_keys',
  'accounts_sudo',
  'exposure_programs',
  'exposure_containers',
  'firewall_rules',
] as const)('keeps a rejected line of %s a finding through a first setup', (key) => {
  addUser('mallory');
  set('exposure.container_ports', {
    containers: [
      {
        container: 'web',
        image: 'web',
        address: '0.0.0.0',
        protocol: 'tcp',
        port: 8080,
        container_port: 80,
        scope: 'any',
      },
    ],
    services: [],
  });
  check();
  const { review } = read(key);
  const line = review?.lines.at(-1);
  const marks = { seen: [review?.mark ?? ''], unexpected: [line?.mark ?? ''] };
  expect(acceptCheck(database, { machineId, checkKey: key, reason: 'x', ...marks }, 'a')).toEqual({ ok: true });
  check({ isSetUp: true });
  expect(read(key).differences.map(({ actual }) => actual)).toEqual([line?.text]);
  expect(read(key).differences[0]?.meaning).toContain(rejectedText);
  expect(read(key).review?.lines.map(({ text }) => text) ?? []).not.toContain(line?.text);
});

it('does not take a clock for wrong that had no time to synchronize since the start', () => {
  const startedBefore = (seconds: number) =>
    set('system.last_start', {
      started_at: new Date(Date.parse(generatedAt) - seconds * 1000).toISOString().replace('.000', ''),
    });
  const { generated_at: generatedAt } = JSON.parse(recorded) as { generated_at: string };
  set('services.clock', { synchronized: false });
  startedBefore(18);
  check();
  expect(read('services_clock').differences).toEqual([]);
  expect(read('services_clock').note).toContain('just started');
  startedBefore(3600);
  check();
  expect(read('services_clock').differences).toHaveLength(1);
  // A restart does not end what was found before.
  startedBefore(18);
  check();
  expect(read('services_clock').differences).toHaveLength(1);
  set('services.clock', { synchronized: true });
  check();
  expect(read('services_clock')).toMatchObject({ state: 'ok', differences: [], note: null });
});

it('keeps a rejected port open while nobody tries it from outside', () => {
  const address = '192.0.2.7';
  outside.answers.push({ address, family: 'ipv4', port: 8080, answer: 'open', isSsh: false });
  check();
  const { review } = read('exposure_from_outside');
  const marks = { seen: [review?.mark ?? ''], unexpected: review?.lines.map(({ mark }) => mark) ?? [] };
  const acceptance = { machineId, checkKey: 'exposure_from_outside', reason: 'x', ...marks } as const;
  expect(acceptCheck(database, acceptance, 'a')).toEqual({ ok: true });
  outside = { answers: [], problems: [], notChecked: [`Not tried from outside: ${address}`] };
  check();
  expect(read('exposure_from_outside')).toMatchObject({ state: 'changed' });
  expect(read('exposure_from_outside').differences).toHaveLength(1);
});

describe('IPV6=no in the settings of UFW', () => {
  const leaveOut = (input: string, forward = 'DROP') => {
    set('firewall.ufw_settings', { ...valueOf<object>('firewall.ufw_settings'), ipv6: false });
    const ipv4 = { active: true, policies: { input: 'DROP', forward: 'DROP', output: 'ACCEPT' }, rules: [] };
    const ipv6 = { active: false, policies: { input, forward, output: 'ACCEPT' }, rules: [] };
    set('firewall.ufw_loaded', { ipv4, ipv6 });
  };
  const values = () => read('firewall_defaults').differences.map(({ actual }) => actual);

  it('is right while the kernel drops everything over IPv6, and a finding when it does not', () => {
    leaveOut('DROP');
    check();
    expect(values()).toEqual([]);
    for (const [input, forward] of [
      ['ACCEPT', 'DROP'],
      ['DROP', 'ACCEPT'],
    ] as const) {
      leaveOut(input, forward);
      check();
      expect(values()).toEqual(['IPv6 is left out']);
    }
  });

  it('is not right while the machine does not say what the kernel does', () => {
    leaveOut('DROP');
    delete valueOf<{ ipv6?: object }>('firewall.ufw_loaded').ipv6;
    check();
    expect(read('firewall_defaults').state).not.toBe('ok');
    expect(read('firewall_defaults').note).toContain('does not say what the kernel does with IPv6');
  });

  it('keeps the finding while nobody can read what is loaded', () => {
    leaveOut('ACCEPT');
    check();
    setAnswer('firewall.ufw_loaded', { status: 'unknown', reason: 'no answer' });
    check();
    expect(values()).toEqual(['IPv6 is left out']);
    leaveOut('DROP');
    check();
    expect(values()).toEqual([]);
  });
});

describe('a machine that was in Fleet before', () => {
  it('counts the rules that hold everywhere at once, and asks the owner to look at the lists', () => {
    addUser('mallory');
    set('ssh.settings', { ...valueOf<object>('ssh.settings'), passwordauthentication: 'yes' });
    check();
    expect(read('ssh_logins').state).toBe('changed');
    expect(messages()).toHaveLength(1);
    const { state, review } = read('accounts_logins');
    expect(state).toBe('not_reviewed');
    expect(review?.lines.map(({ text }) => text).join()).toContain('mallory');
    addUser('eve');
    check();
    expect(accept('accounts_logins', [review?.mark ?? ''])).toMatchObject({ ok: false });
    expect(accept('accounts_logins', [read('accounts_logins').review?.mark ?? ''])).toEqual({ ok: true });
    expect(read('accounts_logins')).toMatchObject({ state: 'ok', accepted: { by: 'owner', reason: 'I did this' } });
    check();
    expect(read('accounts_logins').state).toBe('ok');
    expect(messages()).toHaveLength(1);
  });

  it('does not take a look that never happened for an empty list', () => {
    outside = { answers: [], problems: [], notChecked: ['Choose a machine that checks from outside'] };
    check();
    expect(
      database
        .select()
        .from(expectedState)
        .all()
        .map(({ checkKey }) => checkKey),
    ).not.toContain('exposure_from_outside');
    expect(read('exposure_from_outside').state).toBe('not_checked');
    const before = messages().length;
    outside = {
      answers: [{ address: '192.0.2.7', family: 'ipv4', port: 443, answer: 'open', isSsh: false }],
      problems: [],
      notChecked: [],
    };
    check();
    expect(read('exposure_from_outside').state).toBe('not_reviewed');
    expect(messages()).toHaveLength(before);
  });

  it('needs nobody to look at a list with nothing in it', () => {
    check();
    expect(read('exposure_containers').state).toBe('ok');
    expect(
      database
        .select()
        .from(expectedState)
        .all()
        .map(({ checkKey }) => checkKey),
    ).toContain('exposure_containers');
  });

  it('accepts nothing that the pages do not show', () => {
    check({ isSetUp: true });
    addUser('sam');
    check();
    const seen = read('accounts_logins').differences.map(({ mark }) => mark);
    const expected = database.select().from(expectedState).all();
    for (const values of [{ manageLevel: 'record' }, { lifecycle: 'retired' }, { kind: 'network_device' }] as const) {
      const [before] = database.select().from(machine).all();
      database.update(machine).set(values).run();
      expect(readMachineChecks(database, machineId, now).checks).toEqual([]);
      expect(accept('accounts_logins', seen)).toMatchObject({
        ok: false,
        problem: expect.stringContaining('does not currently check'),
      });
      if (before) database.update(machine).set(before).run();
    }
    expect(database.select().from(expectedState).all()).toEqual(expected);
    expect(accept('accounts_logins', seen)).toEqual({ ok: true });
  });

  it('accepts no list with nothing in it', () => {
    const empty = { items: [], problem: null, notChecked: 'Nobody looked', isReviewed: false };
    check();
    database
      .update(checkResult)
      .set({ status: 'unknown', actual: empty, differences: [], unknownSince: null })
      .where(eq(checkResult.checkKey, 'exposure_programs'))
      .run();
    expect(read('exposure_programs').review).toBeNull();
    expect(accept('exposure_programs', [markOfList(empty.items)])).toMatchObject({ ok: false });
    expect(database.select().from(expectedState).where(eq(expectedState.checkKey, 'exposure_programs')).all()).toEqual(
      [],
    );
  });

  it('starts the checks of a firewall only where the page offers it', () => {
    const start = () => startFirewallChecks(database, machineId, 'alex@example.dev');
    const isOffered = () => readMachineChecks(database, machineId, now).isFirewallSkipped;
    const before = database.select().from(expectedState).all();
    for (const values of [{ manageLevel: 'manage' }, { manageLevel: 'record' }] as const) {
      database.update(machine).set(values).run();
      expect(isOffered()).toBe(false);
      expect(start()).toMatchObject({ ok: false });
    }
    expect(database.select().from(expectedState).all()).toEqual(before);
    database.update(machine).set({ manageLevel: 'monitor' }).run();
    expect(isOffered()).toBe(true);
    expect(start()).toEqual({ ok: true });
    expect(isOffered()).toBe(false);
    expect(start()).toMatchObject({ ok: false });
  });

  it('skips the firewall of a machine that it only monitors', () => {
    database.update(machine).set({ manageLevel: 'monitor' }).run();
    check();
    expect(readMachineChecks(database, machineId, now)).toMatchObject({ isFirewallSkipped: true });
    expect(readMachineChecks(database, machineId, now).checks.filter(({ area }) => area === 'firewall')).toEqual([]);
  });

  it('shows what is open first, and nothing that is right', () => {
    check();
    addUser('mallory');
    set('ssh.settings', { ...valueOf<object>('ssh.settings'), permitrootlogin: 'yes' });
    check();
    const page = readChecksPage(database, now);
    expect(page.checks[0]).toMatchObject({ key: 'ssh_logins', state: 'changed' });
    expect(page.checks.some(({ state }) => state === 'ok')).toBe(false);
    expect(page.history[0]?.message).toContain('Login as root');
  });
});

describe('the sending of logs', () => {
  const [first, second] = ['http://100.64.0.21:9427', 'http://100.64.0.22:9427'];
  const sending = {
    address: first,
    waiting_bytes: 0,
    waiting_since: null,
    bytes_per_day: null,
    overflow_bytes: 0,
    overflow_at: null,
    refused_blocks: 0,
    refused_at: null,
  };
  // The time of the recorded answer, so that it counts as just looked at.
  const recentMoment = (JSON.parse(recorded) as { generated_at: string }).generated_at;
  const before = (minutes: number) => new Date(Date.parse(recentMoment) - minutes * 60_000).toISOString();
  const counted = {
    servers: [sending],
    buffer_bytes: 1_000_000,
    looked_at: null,
    answered_at: recentMoment as string | null,
    uploaded_until: null,
    journal_gap_at: null,
    clock_ahead_seconds: null,
    clock_wrong_at: null,
    suppressed_lines: 0,
    suppressed_at: null,
    suppressed_from: null,
  };
  const running = { running: true, starts_at_boot: true, active_state: 'active', enabled_state: 'enabled' };
  const keys: CheckKey[] = ['services_vlagent', 'services_journal_upload'];
  const values = (key: CheckKey) => read(key).differences.map(({ actual }) => actual);
  const minutesAgo = (minutes: number) => new Date(now.getTime() + 6 * hour - minutes * 60_000).toISOString();
  beforeEach(() => {
    set('services.vlagent', running);
    set('services.journal_upload', running);
    set('services.log_delivery', counted);
    const server = { machineId, address: '100.64.0.21', port: 9427 };
    database.transaction((transaction) => saveLogServer(transaction, server));
  });

  it('is as expected, also with a log server that is away for now', () => {
    const waiting = { ...sending, waiting_bytes: 5000, waiting_since: before(50) };
    set('services.log_delivery', { ...counted, servers: [waiting] });
    check({ keys });
    expect([...values('services_vlagent'), ...values('services_journal_upload')]).toEqual([]);
  });

  it('tells that lines wait for longer than an hour, and that nobody looks', () => {
    const waiting = { ...sending, waiting_bytes: 5000, waiting_since: before(70) };
    set('services.log_delivery', { ...counted, servers: [waiting] });
    check({ keys });
    expect(values('services_vlagent')).toEqual([expect.stringContaining(`Logs for ${first} wait since`)]);
    for (const answeredAt of [before(40), null]) {
      set('services.log_delivery', { ...counted, answered_at: answeredAt });
      check({ keys });
      expect(values('services_vlagent')).toEqual([expect.stringMatching(/^Nothing/)]);
    }
    setAnswer('services.log_delivery', { status: 'absent' });
    check({ keys });
    expect(values('services_vlagent')).toEqual(['Nothing is known about it']);
  });

  it('is a finding when vlagent stopped or sends to another list', () => {
    set('services.vlagent', { ...running, running: false, active_state: 'failed' });
    set('services.log_delivery', { ...counted, servers: [sending, { ...sending, address: second }] });
    check({ keys });
    expect(values('services_vlagent')).toEqual(
      expect.arrayContaining([expect.stringContaining('failed'), `Sends to ${first} and ${second}`]),
    );
  });

  it('tells what was lost for 7 days, and a loss on another day again', () => {
    const lose = (overflowAt: string) =>
      set('services.log_delivery', {
        ...counted,
        servers: [{ ...sending, overflow_bytes: 5_000_000, overflow_at: overflowAt }],
        journal_gap_at: overflowAt,
        suppressed_lines: 12,
        suppressed_at: overflowAt,
        suppressed_from: 'docker.service',
      });
    const lost = minutesAgo(5);
    lose(lost);
    check({ keys });
    expect(values('services_vlagent')).toEqual([expect.stringContaining(`never got to ${first}`)]);
    expect(values('services_journal_upload')).toEqual([
      expect.stringContaining('lost before they were sent'),
      expect.stringContaining('12 lines refused so far, last from docker.service'),
    ]);
    set('services.log_delivery', { ...counted, clock_ahead_seconds: -259_200, clock_wrong_at: lost });
    check({ keys });
    expect(values('services_journal_upload')).toContain(
      `The clock was 72 hours behind the log servers, last seen on ${new Date(lost).toISOString()}`,
    );
    now = new Date(now.getTime() + 8 * 24 * hour);
    check({ keys });
    expect([...values('services_vlagent'), ...values('services_journal_upload')]).toEqual([]);
  });

  it('names the other machine with the same ID', () => {
    const payload = {
      schema_version: 1,
      sections: { system: { machine_id: { status: 'known', value: { id: 'a1'.repeat(16) } } } },
    };
    const { primaryRoleId, locationId } = database.select().from(machine).get() ?? {};
    const other = { name: 'basalt', kind: 'vps', lifecycle: 'active', primaryRoleId, locationId } as const;
    const { id } = database.insert(machine).values(other).returning().get();
    database.insert(snapshot).values({ machineId: id, integration: 'fleet_audit', payload, fetchedAt: now }).run();
    set('system.machine_id', { id: 'a1'.repeat(16) });
    check({ keys });
    expect(values('services_vlagent')).toEqual(['The same /etc/machine-id as basalt']);
    set('system.machine_id', { id: 'a2'.repeat(16) });
    check({ keys });
    expect(values('services_vlagent')).toEqual([]);
  });
});
