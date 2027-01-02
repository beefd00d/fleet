import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { acceptCheck } from '../../src/server/checks/accept';
import { readMachineChecks } from '../../src/server/checks/readChecks';
import { saveResults } from '../../src/server/checks/saveResults';
import { readSubject } from '../../src/server/checks/subject';
import type { Database } from '../../src/server/database/connection';
import { checkResult, machine, machineAddress, notification, snapshot } from '../../src/server/database/schema';
import { recordEvent } from '../../src/server/events/events';
import { readPanel } from '../../src/server/notifications/panel';
import { parseWorkerSettings } from '../../src/server/settings';
import {
  noLook,
  publicSshClosed,
  saveAnswers,
  saveLockdownState,
  saveUnfinishedCheck,
} from '../../src/server/ssh/lockdownState';
import { readPublicSsh } from '../../src/server/ssh/publicSsh';
import { readPublicSshHistory, saveClosing, takeBackClosing } from '../../src/server/ssh/publicSshHistory';
import { parseAudit, type CheckKey } from '../../src/shared';
import { createFullAudit, setAnswer, valueOf, type AuditAnswer } from '../systemAudit';
import { createDatabase, prepareMachines } from '../testDatabase';

const settings = parseWorkerSettings({ NODE_ENV: 'test', FLEET_DATA_DIRECTORY: '/nowhere', FLEET_ADMIN_USER: 'alex' });
const addresses = { ipv4: '192.0.2.7', ipv6: '2001:db8::7' } as const;
const breakIn = 'Someone may have broken in. Check the machine before you change anything.';
type Family = keyof typeof addresses;
type Listening = { port: number; processes: object[] }[];

let database: Database;
let machineId: string;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-30T12:00:00Z') });
  onTestFinished(() => void vi.useRealTimers());
  database = await createDatabase();
  const values = { name: 'atlas', lifecycle: 'active', manageLevel: 'manage' } as const;
  machineId = prepareMachines(database).addMachine(values).id;
  addAddress('ipv4');
});

const addAddress = (family: Family) => {
  const seen = { firstSeenAt: new Date(), lastSeenAt: new Date() };
  const address = addresses[family];
  database
    .insert(machineAddress)
    .values({ machineId, address, family, scope: 'public', source: 'detected', ...seen })
    .run();
};

interface State {
  /** On which SSH listens. */
  ports?: number[];
  /** Those that answer from outside. */
  reached?: number[];
  /** SSH servers of something else, such as one for git in a container, that answer too. */
  others?: number[];
  /** What a port that does not answer does instead. */
  closedAnswer?: 'silent' | 'refused';
  /** When it has another address now. */
  ipv4?: string;
  /** Why the look from outside failed. */
  problems?: string[];
  loginFails?: boolean;
  /** Over which the machine was tried. */
  tried?: Family[];
  isMarked?: boolean;
  /** By default the rules of the firewall agree with the look from outside. */
  openings?: AuditAnswer;
  lockdown?: AuditAnswer;
  prepare?: (audit: ReturnType<typeof createFullAudit>) => void;
  keys?: CheckKey[];
  /** Since the check before. */
  hours?: number;
}

/** The rules that let the whole internet reach these ports. */
const openTo = (families: Family[], ports: number[], source: string | null = null) =>
  families.flatMap((family) => ports.map((port) => ({ family, rule: `-A mine ${port}`, source, ports: [port] })));

/** One check, by default six hours after the one before. Without a mark, as of a machine that was never locked down. */
function check({
  ports = [22, 5822],
  reached = ports,
  others = [],
  closedAnswer = 'silent',
  ipv4 = addresses.ipv4,
  tried = ['ipv4'],
  problems = [],
  loginFails = false,
  isMarked = false,
  openings = { status: 'known', value: openTo(tried, reached) },
  lockdown,
  prepare,
  keys,
  hours = 6,
}: State = {}) {
  vi.setSystemTime(Date.now() + hours * 3_600_000);
  const audit = createFullAudit();
  const listening = valueOf<Listening>(audit, 'ssh.listening').filter(({ port }) => ports.includes(port));
  setAnswer(audit, 'ssh.listening', { status: 'known', value: listening });
  setAnswer(audit, 'ssh.at_next_start', { status: 'known', value: [{ unit: 'ssh.socket', ports }] });
  setAnswer(audit, 'firewall.ssh_openings', openings);
  Object.assign(valueOf<object>(audit, 'recovery.lockdown'), { locked_down: isMarked });
  if (lockdown) setAnswer(audit, 'recovery.lockdown', lockdown);
  prepare?.(audit);
  const parsed = parseAudit(audit);
  const target = database.select().from(machine).get();
  if (!parsed || !target) throw new Error('The recording has another form');
  const answers = tried.flatMap((family) =>
    [22, 5822, ...others].map((port) => {
      const isOpen = reached.includes(port) || others.includes(port);
      const answer = isOpen ? ('open' as const) : closedAnswer;
      return { address: { ...addresses, ipv4 }[family], family, port, answer, isSsh: isOpen };
    }),
  );
  const outside = { answers, problems, notChecked: tried.length > 0 ? [] : ['Nobody looked from outside'] };
  database.transaction((transaction) =>
    saveResults(
      transaction,
      readSubject(transaction, settings, {
        machine: target,
        audit: loginFails ? { problem: 'no login' } : parsed,
        outside,
        now: new Date(),
      }),
      keys ? { keys } : {},
    ),
  );
}
const closed = { ports: [5822], reached: [], isMarked: true };
const checksOf = (area = 'ssh') => readMachineChecks(database, machineId).checks.filter((entry) => entry.area === area);
const open = () => checksOf().flatMap(({ key, differences }) => differences.map(() => key));
const bodies = () =>
  database
    .select()
    .from(notification)
    .orderBy(notification.createdAt)
    .all()
    .map(({ title, body }) => `${title}\n${body}`);
const accept = (checkKey: CheckKey) => {
  const seen = checksOf().flatMap(({ key, differences }) =>
    key === checkKey ? differences.map(({ mark }) => mark) : [],
  );
  const acceptance = { machineId, checkKey, reason: 'On purpose', seen };
  expect(acceptCheck(database, acceptance, 'owner@example.dev')).toEqual({ ok: true });
};
const makeCentral = () => void database.update(machine).set({ isCentral: true }).run();

describe('a machine whose public SSH was never closed', () => {
  it('has one critical finding that says so, and no word of a break-in', () => {
    check();
    expect(open()).toEqual(['ssh_public_ports', 'ssh_public_ports']);
    expect(checksOf()[0]).toMatchObject({ title: 'Public SSH was never closed', severity: 'critical' });
    expect(checksOf()[0]?.advice).toContain('This is an unfinished step of the setup');
    expect(checksOf().map(({ key }) => key)).not.toContain('ssh_listening');
    expect(bodies()).toMatchInlineSnapshot(`
      [
        "atlas: a critical finding
      Public SSH was never closed: ports 22 and 5822 are open to the internet over IPv4
      This is an unfinished step of the setup. To close public SSH, press "Close public SSH" on the machine's page.",
      ]
    `);
  });

  it.each(['manage', 'monitor'] as const)('names the command for the Fleet host, at the level %s', (manageLevel) => {
    makeCentral();
    database.update(machine).set({ manageLevel }).run();
    check();
    expect(bodies()).toMatchInlineSnapshot(`
      [
        "atlas: a critical finding
      Public SSH was never closed: ports 22 and 5822 are open to the internet over IPv4
      This is an unfinished step of the setup. To close public SSH, run ./bootstrap/install.sh --lockdown atlas on the workstation that installed Fleet, in the same folder.",
      ]
    `);
  });

  it('has no step of a setup to offer for a machine that Fleet only monitors', () => {
    database.update(machine).set({ manageLevel: 'monitor' }).run();
    check();
    expect(open()).toEqual(['ssh_public_ports', 'ssh_public_ports']);
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0]).toContain('Fleet only monitors this machine');
    expect(bodies()[0]).not.toMatch(/unfinished|Close public SSH/);
    expect(bodies()[0]).not.toContain(breakIn);
  });

  it('tells it when only the second check can look from outside, and once', () => {
    const openings = { status: 'unknown', reason: 'no answer' };
    check({ tried: [], problems: ['No route'], openings });
    check({ tried: [], problems: ['No route'], openings });
    expect(open()).toEqual(['ssh_listening']);
    check({ openings });
    check({ openings });
    expect(open()).toEqual(['ssh_public_ports', 'ssh_public_ports']);
    expect(bodies()).toMatchInlineSnapshot(`
      [
        "atlas: a critical finding
      SSH also listens on port 22
      Fleet has never seen public SSH closed on this machine. To close public SSH, press "Close public SSH" on the machine's page.",
        "atlas: a critical finding
      Public SSH was never closed: ports 22 and 5822 are open to the internet over IPv4
      This is an unfinished step of the setup. To close public SSH, press "Close public SSH" on the machine's page.",
      ]
    `);
    const neverClosed = 'Public SSH was never closed: ports 22 and 5822 are open to the internet over IPv4';
    expect(readPanel(database).entries.map(({ openFindings }) => openFindings.map(({ text }) => text))).toEqual([
      [neverClosed],
      [neverClosed],
    ]);
  });

  it('tells it again when the same port is open to more than before', () => {
    const rule = { family: 'ipv4', rule: '-A mine -j ACCEPT', ports: [22] };
    const openings = (source: string | null) => ({ status: 'known', value: [{ ...rule, source }] });
    check({ reached: [], openings: openings('203.0.113.0/24') });
    check({ reached: [], openings: openings(null) });
    expect(bodies()).toHaveLength(2);
  });

  it('tells another port that opens later, also while port 22 is known to listen', () => {
    const openings = (ports: number[]) => ({
      status: 'known',
      value: ports.map((port) => ({ family: 'ipv4', rule: `-A mine ${port}`, source: null, ports: [port] })),
    });
    check({ tried: [], openings: { status: 'unknown', reason: 'no answer' } });
    check({ reached: [], openings: openings([22, 2222]) });
    expect(bodies()).toHaveLength(2);
    expect(bodies()[1]).toContain('2222');
    expect(bodies()[1]).not.toContain('ports 22');
  });

  it('stays so after a restart, and after a look that did not try the open address', () => {
    addAddress('ipv6');
    const openings = { status: 'unknown', reason: 'no answer' };
    check({ openings });
    accept('ssh_public_ports');
    database.delete(notification).run();
    check({ openings, loginFails: true, reached: [] });
    check({ openings, tried: ['ipv6'], reached: [] });
    check({ openings });
    expect(bodies()).toEqual([]);
    expect(checksOf()[0]?.key).toBe('ssh_public_ports');
    expect(open()).toEqual([]);
  });

  const rule = [{ family: 'ipv4', rule: '-A mine -j ACCEPT', source: null, ports: [22, 5822] }];
  it.each<[string, State, State]>([
    ['a look that got no answer', { openings: { status: 'known', value: rule } }, { reached: [] }],
    ['one without an answer and an unread firewall', { openings: { status: 'unknown', reason: 'x' } }, { reached: [] }],
    [
      'a look that failed, where only 5822 was open',
      { ports: [5822], openings: { status: 'unknown', reason: 'x' } },
      { tried: [] },
    ],
  ])('is no news after %s, and stays accepted', (_, state, failed) => {
    check(state);
    accept('ssh_public_ports');
    database.delete(notification).run();
    for (let round = 0; round < 3; round += 1) {
      check({ ...state, ...failed });
      check(state);
    }
    expect(bodies()).toEqual([]);
    expect(open()).toEqual([]);
  });

  it('has no word of a break-in when a quick check is the first one, nor in the full check after it', () => {
    check({ keys: ['ssh_public_ports', 'firewall_on'] });
    check({
      prepare: (audit) => void Object.assign(valueOf<object>(audit, 'ssh.settings'), { passwordauthentication: 'yes' }),
    });
    expect(bodies()).toHaveLength(2);
    expect(bodies().join('\n')).not.toContain(breakIn);
  });

  it('still has a finding of its own for another program on port 22', () => {
    check({
      prepare: (audit) => {
        for (const entry of valueOf<Listening>(audit, 'ssh.listening')) {
          if (entry.port === 22)
            entry.processes = [{ program: 'dropbear', executable: '/opt/dropbear', unit: 'x.service' }];
        }
      },
    });
    expect(open()).toContain('ssh_listening');
  });

  it('stays accepted, and each check stands on its own after a lockdown', () => {
    check();
    accept('ssh_public_ports');
    check();
    expect(open()).toEqual([]);
    check(closed);
    expect(checksOf().find(({ key }) => key === 'ssh_listening')?.state).toBe('ok');
    database.delete(notification).run();
    check();
    expect(new Set(open())).toEqual(new Set(['ssh_public_ports', 'ssh_listening']));
    expect(bodies()).toMatchInlineSnapshot(`
      [
        "atlas: 2 critical findings
      Public SSH is open: ports 22 and 5822 over IPv4
      SSH also listens on port 22
      Someone may have broken in. Check the machine before you change anything.",
      ]
    `);
  });
});

describe('a machine whose public SSH was closed and is open now', () => {
  const expectAlarm = () => {
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0]).toContain('Public SSH is open: ports 22 and 5822 over IPv4');
    expect(bodies()[0]).toContain(breakIn);
    expect(checksOf()[0]).toMatchObject({ title: 'Public SSH is open', severity: 'critical' });
  };

  it('is told at once as a possible break-in, also when the mark of the lockdown is gone', () => {
    check(closed);
    database.delete(notification).run();
    check();
    expectAlarm();
  });

  it('is known when it was closed by other means and nobody could try IPv6', () => {
    addAddress('ipv6');
    check({ ports: [5822], reached: [], openings: { status: 'unknown', reason: 'no answer' } });
    expect(bodies()).toEqual([]);
    check();
    expectAlarm();
  });

  it('is known when SSH listened on port 22 behind a closed firewall', () => {
    check({ reached: [] });
    expect(open()).toEqual(['ssh_listening']);
    database.delete(notification).run();
    check();
    expectAlarm();
  });

  it.each([[22, 5822], [5822]])(
    'is known from the firewall while the look from outside fails, with port %i',
    (...ports) => {
      check({ ports, tried: [], problems: ['The other machine did not respond'] });
      database.delete(notification).run();
      check();
      expectAlarm();
    },
  );

  const unread = { status: 'unknown', reason: 'no answer' };
  const incomplete: [string, State, State][] = [
    ['the other machine fails', { problems: ['The other machine did not respond'] }, {}],
    ['the firewall cannot be read', { openings: unread }, { openings: unread }],
  ];

  it.each(incomplete)('is told when it was closed in a check in which %s', (_, whenClosed, whenOpen) => {
    addAddress('ipv6');
    check(whenOpen);
    check({ ports: [5822], reached: [], ...whenClosed });
    database.delete(notification).run();
    check(whenOpen);
    expectAlarm();
    // Once, and not again at each check.
    check(whenOpen);
    expect(bodies()).toHaveLength(1);
  });

  it.each(incomplete)(
    'is told again after it was told and closed in a check in which %s',
    (_, whenClosed, whenOpen) => {
      check({ ports: [5822], reached: [], isMarked: true });
      check(whenOpen);
      check({ ports: [5822], reached: [], isMarked: true, ...whenClosed });
      database.delete(notification).run();
      check(whenOpen);
      expectAlarm();
    },
  );

  it('is told although the owner accepted that it was open, once a whole check saw it closed', () => {
    check();
    accept('ssh_public_ports');
    check({ ports: [5822], reached: [] });
    database.delete(notification).run();
    check();
    expectAlarm();
  });

  it.each<[string, State, State]>([
    ['no check saw it closed', { keys: [] }, { isMarked: true }],
    ['the look that could have seen it failed', { ports: [5822], reached: [], problems: ['No route'] }, {}],
  ])('stays accepted when %s, but counts as closed before', (_, whenClosed, whenOpen) => {
    check();
    accept('ssh_public_ports');
    check(whenClosed);
    database.delete(notification).run();
    check({ ...whenOpen, keys: ['ssh_public_ports'] });
    expect(bodies()).toEqual([]);
    expect(readPublicSshHistory(database, machineId)).toBe('closed_before');
  });

  it('is told when a job closed it and it was opened before the next check', () => {
    check();
    database.delete(notification).run();
    vi.setSystemTime(Date.now() + 1000);
    recordEvent(database, { machineId, type: publicSshClosed, message: 'x', actor: 'fleet' });
    check();
    expectAlarm();
  });

  it('is told when only the firewall of the provider had closed it', () => {
    const value = [{ family: 'ipv4', rule: '-A mine -j ACCEPT', source: null, ports: [22, 5822] }];
    const openings = { status: 'known', value };
    check({ reached: [], openings });
    check({ reached: [], openings });
    database.delete(notification).run();
    // Nobody looked, which says nothing.
    check({ tried: [], openings });
    expect(bodies()).toEqual([]);
    check({ openings });
    expectAlarm();
  });

  it('is told when the installer closed it again and it was opened before the next check', () => {
    const marked = (confirmedAt: string): State => ({
      isMarked: true,
      prepare: (audit) =>
        void Object.assign(valueOf<object>(audit, 'recovery.lockdown'), { confirmed_at: confirmedAt }),
    });
    check({ ...closed, ...marked('2026-12-30T13:00:00Z') });
    check(marked('2026-12-30T13:00:00Z'));
    database.delete(notification).run();
    check(marked('2026-12-30T13:00:00Z'));
    expect(bodies()).toEqual([]);
    check(marked('2026-12-31T13:00:00Z'));
    expectAlarm();
  });

  it('is told when the installer closed it for the first time and it was opened before the next check', () => {
    check({ ports: [5822], reached: [] });
    check();
    database.delete(notification).run();
    check({
      isMarked: true,
      prepare: (audit) =>
        void Object.assign(valueOf<object>(audit, 'recovery.lockdown'), { confirmed_at: '2026-12-31T13:00:00Z' }),
    });
    expectAlarm();
  });

  it('is not told again when a look fails while a container answers on port 22 and the machine itself is closed', () => {
    const state: State = { ports: [5822], reached: [22], isMarked: true, openings: { status: 'known', value: [] } };
    check(state);
    accept('ssh_public_ports');
    database.delete(notification).run();
    for (let round = 0; round < 3; round += 1) {
      check({ ...state, tried: [], problems: ['The other machine did not respond'] });
      check(state);
    }
    expect(bodies()).toEqual([]);
    expect(open()).toEqual([]);
  });

  it('is told again after one look without an answer, which can be a false alarm', () => {
    check();
    database.delete(notification).run();
    check({ openings: { status: 'known', value: openTo(['ipv4'], [22, 5822]) }, reached: [] });
    expect(bodies()).toEqual([]);
    check({ hours: 1 / 60 });
    expectAlarm();
    check();
    expect(bodies()).toHaveLength(1);
  });

  it('is not told again after a restart while it is open', () => {
    check(closed);
    check();
    database.delete(notification).run();
    check({ loginFails: true, reached: [] });
    check();
    expect(bodies()).toEqual([]);
  });

  it('is known from the SSH server that did not listen on port 22', () => {
    check({ ports: [5822], tried: [], openings: { status: 'unknown', reason: 'no answer' } });
    database.delete(notification).run();
    check();
    expectAlarm();
  });

  it('is known from the firewall at home, before the home has an IPv6 address', () => {
    database.update(machine).set({ hosting: 'home' }).run();
    check({ tried: [] });
    database.delete(notification).run();
    addAddress('ipv6');
    check({ tried: ['ipv6'] });
    expect(bodies()).toEqual([expect.stringContaining(breakIn)]);
    expect(bodies()[0]).toContain('Public SSH is open');
  });

  it('is known from a result of 0.3.0 that was never "ok", with every mark gone', () => {
    makeCentral();
    check({ ports: [5822], tried: [], isMarked: true, openings: { status: 'unknown', reason: 'no answer' } });
    database.delete(snapshot).run();
    database.delete(notification).run();
    check();
    expectAlarm();
  });

  it('is known from a quick check too', () => {
    check(closed);
    database.delete(notification).run();
    check({ keys: ['ssh_public_ports', 'firewall_on'] });
    expectAlarm();
  });

  it.each<[string, () => void]>([
    [
      'the event of the job',
      () => recordEvent(database, { machineId, type: publicSshClosed, message: 'x', actor: 'fleet' }),
    ],
    [
      'an event of 0.3.0',
      () => {
        const message = 'As expected again, Public SSH is closed: Port 22 over IPv4: Open to the internet';
        recordEvent(database, { machineId, type: 'check_changed', message, actor: 'fleet' });
      },
    ],
    [
      'the end of the finding about port 22 in 0.3.0',
      () => {
        const message = 'As expected again, SSH listens only on its own port: SSH listens on port 22';
        recordEvent(database, { machineId, type: 'check_changed', message, actor: 'fleet' });
      },
    ],
    [
      'the last result of 0.3.0',
      () => {
        check({ ports: [5822], reached: [] });
        database.delete(snapshot).run();
      },
    ],
    [
      'the saved state of the lockdown',
      () => {
        const payload = { isLockedDown: true, since: null };
        database.insert(snapshot).values({ machineId, integration: 'lockdown', payload, fetchedAt: new Date() }).run();
      },
    ],
  ])('is known from %s', (_, prepare) => {
    prepare();
    database.delete(notification).run();
    check();
    expectAlarm();
  });

  it('is known from the copy that the lockdown left on the machine', () => {
    const value = { locked_down: false, confirmed_at: null, restore_goes_back_to: '2026-12-01T00:00:00Z' };
    check({ lockdown: { status: 'known', value } });
    expectAlarm();
  });

  it('is never taken for one that was not closed when the machine does not say it', () => {
    check({ lockdown: { status: 'unknown', reason: 'no answer' } });
    expectAlarm();
    expect(open()).toContain('ssh_listening');
  });

  it('is never taken for one that was not closed on a Proxmox node, whose firewall leaves no mark', () => {
    const node = prepareMachinesOfNode();
    database.update(machine).set({ primaryRoleId: node }).run();
    check();
    expect(bodies()[0]).toContain(breakIn);
  });
});

const prepareMachinesOfNode = () => {
  const found = database.query.role.findFirst({ where: (role) => eq(role.code, 'pve') }).sync();
  if (!found) throw new Error('No role');
  return found.id;
};

describe('a machine that only looks as if its SSH was never closed', () => {
  const toEverybody: AuditAnswer = { status: 'known', value: openTo(['ipv4'], [22, 5822]) };
  const toOffice: AuditAnswer = { status: 'known', value: openTo(['ipv4'], [22, 5822], '203.0.113.9') };
  const rulesClosed: AuditAnswer = { status: 'known', value: [] };
  const checksOfFiveDays = 20;
  const repeat = (state: State) => {
    for (let round = 0; round < checksOfFiveDays; round += 1) check(state);
  };
  /** Told at the same check, as a break-in, with a finding for each of both. */
  const expectOpened = () => {
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0]).toContain('Public SSH is open: ports 22 and 5822 over IPv4');
    expect(bodies()[0]).toContain(breakIn);
    expect(bodies()[0]).not.toContain('never closed');
    expect(new Set(open())).toEqual(new Set(['ssh_public_ports', 'ssh_listening']));
  };
  const forgetMessages = () => void database.delete(notification).run();

  it.each([
    ['IPv6 tested', 6, false],
    ['IPv6 untested', 6, true],
    ['half an hour later', 0.5, false],
  ])('was open to one address, accepted, and is then open to everybody: %s', (_, hours, hasIpv6) => {
    if (hasIpv6) addAddress('ipv6');
    check({ reached: [], openings: toOffice });
    expect(bodies()[0]).toContain(breakIn);
    accept('ssh_public_ports');
    check({ reached: [], openings: toOffice });
    expect(open()).toEqual(['ssh_listening']);
    forgetMessages();
    check({ openings: toEverybody, hours });
    expectOpened();
  });

  it('was closed while another SSH server was open and accepted', () => {
    const git: State = { ports: [5822], reached: [], others: [2222] };
    check(git);
    expect(bodies()[0]).toContain('Public SSH is open: port 2222 over IPv4');
    accept('ssh_public_ports');
    check(git);
    forgetMessages();
    check({ others: [2222] });
    expectOpened();
  });

  it('still has its finding about port 22 behind a closed firewall while another SSH server is open', () => {
    check({ reached: [], others: [2222] });
    expect(new Set(open())).toEqual(new Set(['ssh_public_ports', 'ssh_listening']));
    expect(bodies()[0]).toContain('SSH also listens on port 22');
  });

  it('was open with everything accepted, then closed by hand while another server stayed open', () => {
    check({ others: [2222] });
    expect(bodies()[0]).toContain('Public SSH was never closed: ports 22 and 5822 are open');
    expect(bodies()[0]).toContain('Public SSH is open: port 2222 over IPv4');
    accept('ssh_public_ports');
    repeat({ ports: [5822], reached: [], others: [2222] });
    forgetMessages();
    check({ others: [2222] });
    expectOpened();
  });

  it('refused for days, and keeps its finding about port 22 in the meantime', () => {
    check({ openings: rulesClosed });
    repeat({ reached: [], closedAnswer: 'refused' });
    expect(open()).toEqual(['ssh_listening']);
    forgetMessages();
    check({ openings: rulesClosed });
    expectOpened();
  });

  it.each([true, false])(
    'was closed by the firewall of the provider for days, with an untested IPv6: %s',
    (hasIpv6) => {
      if (hasIpv6) addAddress('ipv6');
      check({ openings: toEverybody });
      expect(bodies()[0]).toContain('Public SSH was never closed');
      forgetMessages();
      repeat({ reached: [], openings: toEverybody });
      // The finding cannot end, because the rules of the machine are still open.
      expect(bodies()).toEqual([]);
      expect(checksOf()[0]?.title).toBe('Public SSH is open');
      check({ openings: toEverybody });
      expectOpened();
    },
  );

  it('was silent once while port 22 still listened', () => {
    check();
    forgetMessages();
    check({ reached: [] });
    expect(open()).toEqual(['ssh_listening']);
    forgetMessages();
    check({ hours: 0.5 });
    expect(bodies()[0]).toContain(breakIn);
    expect(new Set(open())).toEqual(new Set(['ssh_public_ports', 'ssh_listening']));
  });

  it('had only another SSH server open in the result of an older version', () => {
    const git: State = { ports: [5822], reached: [], others: [2222] };
    check(git);
    accept('ssh_public_ports');
    check(git);
    database.delete(snapshot).run();
    forgetMessages();
    check({ others: [2222] });
    expectOpened();
  });
});

describe('a machine whose openings change', () => {
  const ruled = (port: number[], source: string | null = null): AuditAnswer => ({
    status: 'known',
    value: openTo(['ipv4'], port, source),
  });

  it('is told when one of two accepted addresses was taken away and is let in again', () => {
    const [first, second] = ['203.0.113.9', '198.51.100.9'].map((source) => openTo(['ipv4'], [5822], source));
    const state = (...rules: object[]): State => ({
      ports: [5822],
      reached: [],
      openings: { status: 'known', value: rules.flat() },
    });
    check(state(first ?? [], second ?? []));
    accept('ssh_public_ports');
    database.delete(notification).run();
    check(state(first ?? []));
    expect(open()).toEqual([]);
    expect(bodies()).toEqual([]);
    check(state(first ?? [], second ?? []));
    expect(open()).toEqual(['ssh_public_ports']);
    expect(bodies()).toHaveLength(1);
  });

  it('is told when what was accepted for everybody was narrowed to one address and is open to everybody again', () => {
    check();
    accept('ssh_public_ports');
    check({ reached: [], openings: ruled([22, 5822], '203.0.113.9') });
    accept('ssh_public_ports');
    database.delete(notification).run();
    check();
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0]).toContain('Public SSH is open: ports 22 and 5822 over IPv4');
    expect(bodies()[0]).toContain(breakIn);
  });

  it('stays accepted after a silent look when the rules let in one address all the time', () => {
    const openings = ruled([22, 5822], '203.0.113.9');
    check({ openings });
    accept('ssh_public_ports');
    accept('ssh_listening');
    check({ reached: [], openings });
    database.delete(notification).run();
    check({ openings });
    expect(bodies()).toEqual([]);
    expect(open()).toEqual([]);
  });

  it('has its finding about port 22 when a rule for every port is gone and IPv6 cannot be tried', () => {
    addAddress('ipv6');
    const problems = ['No route over IPv6'];
    const everyPort = { status: 'known', value: [{ family: 'ipv4', rule: '-A mine', source: null, ports: [] }] };
    check({ tried: [], openings: everyPort, problems });
    accept('ssh_public_ports');
    check({ tried: [], openings: everyPort, problems });
    expect(open()).toEqual([]);
    check({ tried: [], openings: ruled([]), problems });
    expect(open()).toContain('ssh_listening');
  });

  it.each<[string, AuditAnswer]>([
    ['one address', ruled([22, 5822], '203.0.113.9')],
    ['nobody', ruled([])],
  ])('has its finding about port 22 when the rules let in %s and IPv6 cannot be tried', (_, openings) => {
    addAddress('ipv6');
    const problems = ['No route over IPv6'];
    check({ problems });
    accept('ssh_public_ports');
    check({ problems });
    expect(open()).toEqual([]);
    check({ reached: [], openings, problems });
    expect(open()).toContain('ssh_listening');
  });

  it('is still never closed when SSH starts on the port of the setup too', () => {
    check({ ports: [22] });
    check();
    check();
    expect(bodies()).toHaveLength(2);
    expect(bodies()[1]).toContain('Public SSH was never closed: port 5822 is open');
    expect(bodies().join('\n')).not.toContain(breakIn);
  });

  it('is told when a new address answers after the old one never did', () => {
    const openings = ruled([22, 5822]);
    check({ reached: [], openings });
    check({ reached: [], openings });
    database.delete(notification).run();
    const old = addresses.ipv4;
    database.update(machineAddress).set({ address: '192.0.2.8' }).where(eq(machineAddress.address, old)).run();
    check({ openings, ipv4: '192.0.2.8' });
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0]).toContain(breakIn);
  });
});

describe('what the Overview says about a look from outside', () => {
  const lockedDownAt = '2026-12-30T12:00:00Z';
  const overview = () => readPublicSsh(database, machineId, settings);
  beforeEach(() => {
    addAddress('ipv6');
    const state = {
      isLockedDown: true,
      since: lockedDownAt,
      closedAddresses: [addresses.ipv4],
      hasCheckFinished: true,
    };
    saveLockdownState(database, machineId, { ...state, isRestartChecked: true });
  });

  it('names the time of the check that tried IPv6, and not that nobody did', () => {
    check({ ...closed });
    expect(overview()?.finding).toContain('It has not been checked from outside over IPv6');
    check({ ...closed, tried: ['ipv4', 'ipv6'] });
    expect(overview()).toMatchObject({ state: 'closed_unseen' });
    expect(overview()?.finding).not.toContain('It has not been checked');
    expect(overview()?.finding).toContain('got no response from SSH over IPv6 (2001:db8::7)');
  });

  it('learns nothing from the silence of a machine that is off', () => {
    const answered = [22, 5822].map((port) => ({ host: addresses.ipv6, port }));
    saveAnswers(database, machineId, { answered, lost: [] });
    check({ ...closed, tried: ['ipv4', 'ipv6'], loginFails: true });
    expect(overview()?.state).toBe('closed_unseen');
  });

  it('calls it closed when both ports answered there before', () => {
    const answered = [22, 5822].map((port) => ({ host: addresses.ipv6, port }));
    saveAnswers(database, machineId, { answered, lost: [] });
    check({ ...closed, tried: ['ipv4', 'ipv6'] });
    expect(overview()?.state).toBe('closed');
  });

  it('forgets the silence when something answers, and does not count one from before the lockdown', () => {
    check({ ...closed, tried: ['ipv4', 'ipv6'] });
    check({ ...closed, tried: ['ipv6'], closedAnswer: 'refused' });
    expect(overview()?.finding).toContain('It has not been checked from outside over IPv6');
    check({ ...closed, tried: ['ipv6'] });
    saveLockdownState(database, machineId, {
      isLockedDown: true,
      since: '2027-01-30T12:00:00Z',
      hasCheckFinished: true,
    });
    expect(overview()?.finding).not.toContain('got no response from SSH');
    // A mark that somebody wrote can be without its date.
    saveLockdownState(database, machineId, { isLockedDown: true, since: null, hasCheckFinished: true });
    expect(overview()?.state).toBe('closed_unseen');
    expect(overview()?.finding).not.toContain('got no response from SSH');
  });
});

describe('a machine where Tailscale stops and starts', () => {
  const tailnet = '100.64.0.0/10';
  /** While Tailscale runs, its own rules refuse its range elsewhere, so a rule for everybody lets that in as well. */
  const openings = (isRunning: boolean, sources: (string | null)[] = [null]): AuditAnswer => ({
    status: 'known',
    value: [...sources, ...(isRunning ? [tailnet] : [])].flatMap((source) => openTo(['ipv4'], [22, 5822], source)),
  });
  const values = () =>
    checksOf().flatMap(({ key, differences }) =>
      key === 'ssh_public_ports' ? differences.map(({ actual }) => actual) : [],
    );

  it.each([true, false])('is not told again that SSH is open, whichever came first: %s', (isRunning) => {
    check({ openings: openings(isRunning) });
    expect(bodies()).toHaveLength(1);
    const [first] = values();
    for (const isRunningNow of [!isRunning, isRunning, !isRunning]) {
      check({ openings: openings(isRunningNow) });
      expect(values()).toHaveLength(2);
    }
    expect(values()[0]).not.toBe(first);
    expect(bodies()).toHaveLength(1);
  });

  it('stays accepted', () => {
    check({ openings: openings(false) });
    accept('ssh_public_ports');
    database.delete(notification).run();
    for (const isRunning of [true, false, true]) check({ openings: openings(isRunning) });
    expect(open()).toEqual([]);
    expect(bodies()).toEqual([]);
  });

  it('is told when SSH opens to everybody beside the tailnet, and when another port does', () => {
    check({ reached: [], openings: openings(true, []) });
    database.delete(notification).run();
    check({ reached: [], openings: openings(true) });
    expect(bodies()).toHaveLength(1);
    const more = openTo(['ipv4'], [2222]);
    check({ reached: [], openings: { status: 'known', value: [...openTo(['ipv4'], [22, 5822]), ...more] } });
    expect(bodies()).toHaveLength(2);
    expect(bodies()[1]).toContain('2222');
    expect(bodies()[1]).not.toContain('5822');
  });

  it('is told again after it was narrowed to some and opens to everybody', () => {
    check({ openings: openings(true) });
    check({ reached: [], openings: openings(true, ['203.0.113.0/24']) });
    expect(bodies()).toHaveLength(1);
    check({ openings: openings(true) });
    expect(bodies()).toHaveLength(2);
    expect(bodies()[1]).toContain(breakIn);
  });
});

it('says who can reach SSH, with every source and its rule', () => {
  const meanings = () =>
    checksOf().flatMap(({ key, differences }) =>
      key === 'ssh_public_ports' ? differences.map(({ meaning }) => meaning) : [],
    );
  const rules = (...sources: (string | null)[]): AuditAnswer => ({
    status: 'known',
    value: sources.map((source) => ({ family: 'ipv4', rule: `-A mine ${source}`, source, ports: [5822] })),
  });
  check({ reached: [], openings: rules('203.0.113.9/32') });
  expect(meanings()).toEqual([
    expect.stringMatching(/^Whoever connects from 203\.0\.113\.9\/32 can try to log in there\. .*203\.0\.113\.9/),
  ]);
  check({ reached: [], openings: rules('203.0.113.9/32', '198.51.100.0/24') });
  expect(meanings()).toEqual([
    expect.stringMatching(
      /^Whoever connects from 203\.0\.113\.9\/32 and 198\.51\.100\.0\/24 can .*mine 203\.0\.113\.9\/32\. .*mine 198\.51/,
    ),
  ]);
  check({ reached: [], openings: rules('203.0.113.9/32', null) });
  expect(meanings()).toEqual([expect.stringMatching(/^Anyone on the internet can try .*mine null\.$/)]);
  const many = Array.from({ length: 7 }, (_, number) => `198.51.100.${number}/32`);
  check({ reached: [], openings: rules(...many) });
  expect(meanings()).toEqual([expect.stringMatching(/and 2 more can try .*And 2 more rules\.$/)]);
});

describe('a machine that is open on purpose, and accepted', () => {
  beforeEach(() => {
    check();
    accept('ssh_public_ports');
    database.delete(notification).run();
  });
  const stillOpen: AuditAnswer = { status: 'known', value: openTo(['ipv4'], [22, 5822]) };

  it('is not told after looks without an answer while its rules stay open', () => {
    check({ reached: [], openings: stillOpen });
    check({ reached: [], openings: stillOpen });
    check();
    check();
    expect(bodies()).toEqual([]);
    expect(open()).toEqual([]);
  });

  it('still counts as never closed after a lockdown job that changed nothing', () => {
    saveUnfinishedCheck(database, machineId, 'It failed.');
    check();
    expect(readPublicSshHistory(database, machineId)).toBe('never_closed');
    expect(bodies()).toEqual([]);
    expect(open()).toEqual([]);
  });

  it('counts as closed before after one that may have changed something, also when the next one changed nothing', () => {
    saveUnfinishedCheck(database, machineId, 'It failed.', { ...noLook, mayHaveChanged: true });
    saveUnfinishedCheck(database, machineId, 'It failed.');
    check();
    expect(readPublicSshHistory(database, machineId)).toBe('closed_before');
  });

  it('counts as closed before when a job began to close it, also when that was undone without the job seeing it', () => {
    saveClosing(database, machineId);
    check();
    expect(readPublicSshHistory(database, machineId)).toBe('closed_before');
    expect(bodies()).toEqual([]);
    expect(open()).toEqual([]);
  });
});

describe('a lockdown that the machine undid by itself', () => {
  const savedAt = '2026-12-31T05:59:00Z';
  const undone = { finished_at: '2026-12-31T06:10:00Z', saved_at: savedAt, result: 'restored', was_unconfirmed: true };
  /** `restore_goes_back_to` stays after an undo. */
  const afterArming =
    (undo: object, restoreTo: string | null = savedAt): State['prepare'] =>
    (audit) => {
      setAnswer(audit, 'recovery.undo', { status: 'known', value: { armed: false, saved_at: savedAt, ...undo } });
      Object.assign(valueOf<object>(audit, 'recovery.lockdown'), { restore_goes_back_to: restoreTo });
    };
  const waiting: State = { ports: [5822], reached: [], prepare: afterArming({ armed: true, last_run: null }) };
  const history = () => readPublicSshHistory(database, machineId);
  const expectNoAlarm = () => {
    expect(history()).toBe('never_closed');
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0]).not.toContain(breakIn);
  };

  it('leaves public SSH never closed, also when a check ran in between', () => {
    check();
    check(waiting);
    expect(open()).toContain('ssh_public_ports');
    expect(checksOf().find(({ key }) => key === 'ssh_public_ports')?.note).toContain('not confirmed yet');
    check(waiting);
    check({ prepare: afterArming({ last_run: undone }) });
    expectNoAlarm();
    check({ prepare: afterArming({ last_run: undone }) });
    expectNoAlarm();
  });

  it('leaves it never closed when no check ran in between', () => {
    check();
    check({ prepare: afterArming({ last_run: undone }) });
    expectNoAlarm();
  });

  it.each([
    ['nothing is recorded', { last_run: null }],
    [
      'the machine does not say that the change was unconfirmed',
      { last_run: { ...undone, was_unconfirmed: undefined } },
    ],
    ['somebody opened a confirmed lockdown', { last_run: { ...undone, was_unconfirmed: false } }],
    ['not everything was put back', { last_run: { ...undone, result: 'incomplete' } }],
    ['another change was undone', { last_run: { ...undone, saved_at: '2026-12-31T05:58:00Z' } }],
  ])('counts as closed before when %s', (_why, undo) => {
    check();
    check(waiting);
    check({ prepare: afterArming(undo, null) });
    expect(history()).toBe('closed_before');
    expect(bodies().at(-1)).toContain(breakIn);
  });

  it('counts as closed before once the lockdown is confirmed', () => {
    check();
    check(waiting);
    check(closed);
    expect(history()).toBe('closed_before');
    expect(open()).toEqual([]);
  });

  it('does not excuse a closing before the change', () => {
    check({ ports: [5822], reached: [] });
    check(waiting);
    check({ prepare: afterArming({ last_run: undone }) });
    expect(history()).toBe('closed_before');
  });

  const opened = afterArming({ last_run: { ...undone, was_unconfirmed: false } });

  it('is told once when somebody opened a confirmed one before any check saw it closed', () => {
    check();
    expect(bodies()[0]).toContain('Public SSH was never closed');
    check({ prepare: opened });
    expect(history()).toBe('closed_before');
    expect(bodies()).toHaveLength(2);
    expect(bodies()[1]).toContain('Public SSH is open: ports 22 and 5822 over IPv4');
    expect(bodies()[1]).toContain(breakIn);
    check({ prepare: opened });
    expect(bodies()).toHaveLength(2);
  });

  it('is told too when a job of Fleet had begun it and did not see the end', () => {
    check();
    saveClosing(database, machineId);
    check({ prepare: opened });
    expect(bodies()).toHaveLength(2);
    expect(bodies()[1]).toContain(breakIn);
  });

  it('is not told while the change is still waiting to be confirmed', () => {
    check();
    check({ prepare: afterArming({ armed: true, last_run: null }) });
    expect(bodies()).toHaveLength(1);
  });

  it('is taken back by the job that saw the undo, unless a check came between', () => {
    check();
    saveClosing(database, machineId);
    expect(history()).toBe('closed_before');
    takeBackClosing(database, machineId);
    check({ prepare: afterArming({ last_run: undone }) });
    expectNoAlarm();
    saveClosing(database, machineId);
    check();
    takeBackClosing(database, machineId);
    expect(history()).toBe('closed_before');
  });
});

it('says nothing of a machine that is closed', () => {
  check(closed);
  expect(open()).toEqual([]);
  expect(bodies().join('\n')).not.toContain('SSH');
});

describe('a machine at home', () => {
  beforeEach(() => void database.update(machine).set({ hosting: 'home' }).run());

  it('has no finding for SSH in the home network', () => {
    check({ reached: [], tried: [] });
    expect(open()).toEqual([]);
  });

  it('is found when SSH is open over IPv6', () => {
    addAddress('ipv6');
    check({ tried: ['ipv6'] });
    expect(bodies()).toEqual([
      expect.stringContaining('Public SSH was never closed: ports 22 and 5822 are open to the internet over IPv6'),
    ]);
  });
});

describe('IPv6 that nobody tried from outside', () => {
  const untested = 'IPv6 was not tested from outside, see Settings > Checks';

  it('is named in the finding while SSH listens there', () => {
    addAddress('ipv6');
    check();
    expect(bodies()[0]).toContain(`over IPv4. ${untested}`);
    check({ tried: ['ipv4', 'ipv6'] });
    expect(JSON.stringify(readPanel(database).entries[0]?.openFindings)).not.toContain(untested);
  });

  it('is not named without a public IPv6 address', () => {
    check();
    expect(bodies()[0]).not.toContain('IPv6');
  });
});

describe('the sentence about a break-in', () => {
  const prepare: State['prepare'] = (audit) =>
    Object.assign(valueOf<object>(audit, 'ssh.settings'), { passwordauthentication: 'yes' });

  it('is not said for what was there at the first check, and is for what comes later', () => {
    check({ prepare });
    expect(bodies()[0]).toContain('Root or password logins are possible');
    expect(bodies()[0]).not.toContain(breakIn);
    check();
    check({ prepare });
    expect(bodies()).toHaveLength(2);
    expect(bodies()[1]).toContain(breakIn);
  });
});

describe('a checks program that is older than Fleet', () => {
  const prepare: State['prepare'] = (audit) => {
    delete audit.sections.ssh?.at_next_start;
  };
  const ofProgram = () => checksOf('services').find(({ key }) => key === 'audit_program');

  it('is one warning with what to do, and no technical text in another check', () => {
    check({ ...closed, prepare });
    expect(ofProgram()).toMatchObject({ severity: 'warning', title: 'The checks program is older than Fleet' });
    expect(ofProgram()?.differences[0]?.meaning).toContain('run the setup of this machine again');
    const notes = readMachineChecks(database, machineId).checks.flatMap(({ note }) => note ?? []);
    expect(new Set(notes)).toEqual(
      new Set(['The checks program on this machine is older than Fleet, so it does not report this']),
    );
    makeCentral();
    check({ ...closed, prepare });
    expect(ofProgram()?.differences[0]?.meaning).toContain('Run install.sh again');
    check(closed);
    expect(ofProgram()?.state).toBe('ok');
  });

  it('is not the reason when a program that is not older leaves something out', () => {
    check({
      ...closed,
      prepare: (audit) => {
        Object.assign(audit, { script_version: '999.0.0' });
        prepare(audit);
      },
    });
    expect(ofProgram()?.state).toBe('ok');
    const notes = readMachineChecks(database, machineId).checks.flatMap(({ note }) => note ?? []);
    expect(notes).toEqual([expect.stringContaining('ssh.at_next_start is not known to the fleet-audit')]);
  });

  it('is also the reason when a part of an answer is missing', () => {
    check({
      ...closed,
      prepare: (audit) => {
        const rules = valueOf<Record<string, { tailnet_rules_come_first?: boolean }>>(audit, 'firewall.docker_rules');
        for (const family of Object.values(rules)) delete family.tailnet_rules_come_first;
      },
    });
    expect(ofProgram()?.differences).toHaveLength(1);
    const row = database.select().from(checkResult).where(eq(checkResult.checkKey, 'firewall_docker_rules')).get();
    expect(JSON.stringify(row?.actual)).toContain('older than Fleet');
  });
});
