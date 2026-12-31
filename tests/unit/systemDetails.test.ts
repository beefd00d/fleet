import { and, asc, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { machine, systemDetails } from '../../src/server/database/schema';
import { applyDetection } from '../../src/server/detection/applyDetection';
import { endOfDay, startOfDay } from '../../src/server/systemDetails/dayBounds';
import {
  readSystemChanges,
  readSystemOverview,
  readSystemSection,
} from '../../src/server/systemDetails/readSystemDetails';
import { removeOldVersions } from '../../src/server/systemDetails/saveSystemDetails';
import { searchSystemDetails } from '../../src/server/systemDetails/searchSystemDetails';
import { restoreVersion, shortenVersion, type SectionData } from '../../src/server/systemDetails/versions';
import { describeLevel, systemSections, type SystemSection } from '../../src/shared';
import { createFullAudit, setAnswer, valueOf, type RecordedAudit } from '../systemAudit';
import { createDatabase, prepareMachines } from '../testDatabase';

const timeZone = 'America/Chicago';
const start = new Date('2026-11-02T18:00:00Z');
const daysLater = (days: number) => new Date(start.getTime() + days * 86_400_000);

let database: Database;
let machineId: string;
beforeEach(async () => {
  vi.stubEnv('FLEET_OWNER_LOGINS', 'owner@example.dev');
  vi.stubEnv('FLEET_TIMEZONE', timeZone);
  database = await createDatabase();
  machineId = prepareMachines(database).addMachine({ name: 'atlas', lifecycle: 'active' }).id;
});

function save(audit: unknown, seenAt: Date, id = machineId) {
  const result = applyDetection(database, { machineId: id, audit, seenAt });
  if (!result.ok) throw new Error(result.problem);
}
const versionsOf = (section: SystemSection) =>
  database
    .select()
    .from(systemDetails)
    .where(and(eq(systemDetails.machineId, machineId), eq(systemDetails.section, section)))
    .orderBy(asc(systemDetails.firstSeenAt))
    .all();
const countVersions = () => database.select().from(systemDetails).all().length;
const changesBetween = (from: string, to: string) =>
  readSystemChanges(database, { machineId, from, to }, timeZone).changes;
const allChanges = () => changesBetween('2026-11-01', '2027-11-30');
const listOf = (section: SystemSection, key: string, day?: string) =>
  readSystemSection(database, { machineId, section, day }, timeZone)?.lists.find((list) => list.key === key)?.rows ??
  [];
/** An audit in which something is different. */
function changed(change: (audit: RecordedAudit) => void) {
  const audit = createFullAudit();
  change(audit);
  return audit;
}
const user = (name: string) => ({
  name,
  user_id: 1001,
  group_id: 1001,
  home: `/home/${name}`,
  shell: '/bin/bash',
  password: 'set',
});
const addUser = (audit: RecordedAudit, name = 'blair') =>
  valueOf<unknown[]>(audit, 'accounts.login_users').push(user(name));

describe('the sections', () => {
  it('fills every one from the samples', () => {
    save(createFullAudit(), start);
    expect(readSystemOverview(database, machineId).every(({ seenAt }) => seenAt)).toBe(true);
    for (const section of systemSections) {
      const page = readSystemSection(database, { machineId, section }, timeZone);
      expect(page?.notes, section).toEqual([]);
      expect((page?.values.length ?? 0) + (page?.lists.flatMap(({ rows }) => rows).length ?? 0), section).not.toBe(0);
    }
    const system = readSystemSection(database, { machineId, section: 'system' }, timeZone);
    expect(system?.values).toContainEqual({ key: 'release', title: 'Security updates until', text: '2029-05-31' });
    expect(listOf('containers', 'containers')[0]?.facts).toContainEqual({
      label: 'Environment variables',
      text: 'NGINX_VERSION',
    });
    expect(listOf('services_and_schedules', 'cronJobs')[0]?.name).toContain('<hidden>');
  });

  it('says what an older fleet-audit does not give', () => {
    const audit = createFullAudit();
    delete audit.sections.software;
    save(audit, start);
    expect(readSystemOverview(database, machineId).find(({ section }) => section === 'software')?.seenAt).toBeNull();
    expect(readSystemSection(database, { machineId, section: 'software' }, timeZone)).toBeNull();
  });
});

describe('changes', () => {
  it('shows a new user and a new firewall rule with the date, and what was there before', () => {
    save(createFullAudit(), start);
    save(
      changed((audit) => {
        addUser(audit);
        const { rules } = valueOf<{ rules: { to_port: string; comment: string }[] }>(audit, 'firewall.ufw_rules');
        rules.push({ ...rules[1], to_port: '8443', comment: '' });
      }),
      daysLater(3),
    );
    expect(allChanges()).toMatchObject([
      { section: 'firewall', kind: 'added', name: 'allow in to port 8443 (tcp)', at: expect.stringContaining('Nov 5') },
      { section: 'accounts', kind: 'added', name: 'blair', at: expect.stringContaining('Nov 5') },
    ]);
    expect(changesBetween('2026-11-06', '2026-11-09')).toEqual([]);
    expect(listOf('accounts', 'users', '2026-11-04').map(({ name }) => name)).not.toContain('blair');
    expect(listOf('accounts', 'users', '2026-11-05').map(({ name }) => name)).toContain('blair');
    expect(readSystemSection(database, { machineId, section: 'accounts', day: '2026-11-01' }, timeZone)).toBeNull();
  });

  it('compares the two ends, and says what was different only in between', () => {
    const withVersion = (version: string) =>
      changed((audit) => {
        const [first] = valueOf<{ version: string }[]>(audit, 'software.packages');
        if (first) first.version = version;
      });
    save(withVersion('1'), start);
    save(withVersion('2'), daysLater(1));
    save(
      changed((audit) => {
        valueOf<{ version: string }[]>(audit, 'software.packages').forEach((item) => (item.version = '3'));
        addUser(audit);
      }),
      daysLater(2),
    );
    save(withVersion('3'), daysLater(3));
    const changes = allChanges();
    expect(changes.find(({ name }) => name === 'openssl')).toMatchObject({
      kind: 'changed',
      changes: [{ label: 'Version', before: '1', after: '3' }],
    });
    expect(changes.find(({ name }) => name === 'blair')).toMatchObject({ kind: 'returned' });
  });

  it('notices another order of firewall rules, and no other order', () => {
    save(createFullAudit(), start);
    save(
      changed((audit) => {
        valueOf<{ rules: unknown[] }>(audit, 'firewall.ufw_rules').rules.reverse();
        valueOf<unknown[]>(audit, 'software.packages').reverse();
      }),
      daysLater(1),
    );
    expect(allChanges()).toMatchObject([{ section: 'firewall', kind: 'moved' }]);
    expect(versionsOf('software')).toHaveLength(1);
  });
});

describe('an answer with something missing', () => {
  it('makes no change of a section that could not be read once, and says so meanwhile', () => {
    save(createFullAudit(), start);
    const before = countVersions();
    save(
      changed((audit) => {
        for (const checks of Object.values(audit.sections)) {
          for (const check of Object.keys(checks)) checks[check] = { status: 'unknown', reason: 'timed out' };
        }
      }),
      daysLater(1),
    );
    const software = readSystemSection(database, { machineId, section: 'software' }, timeZone);
    expect(software?.notes.join()).toMatch(/Packages could not be read since Nov 3.*timed out/);
    expect(software?.seenAt).toContain('Nov 2');
    save(createFullAudit(), daysLater(2));
    expect(countVersions()).toBe(before);
    expect(allChanges()).toEqual([]);
    expect(readSystemSection(database, { machineId, section: 'software' }, timeZone)?.notes).toEqual([]);
  });

  it('keeps what an incomplete list leaves out, until a complete one', () => {
    const partial = (names: string[], problems = ['one file could not be read']) =>
      changed((audit) =>
        setAnswer(audit, 'accounts.login_users', { status: 'partial', value: names.map(user), problems }),
      );
    const names = () => listOf('accounts', 'users').map(({ name }) => name);
    const complete = changed((audit) =>
      setAnswer(audit, 'accounts.login_users', { status: 'known', value: [user('alex'), user('blair')] }),
    );
    save(complete, start);
    save(partial(['alex', 'casey']), daysLater(1));
    expect(names()).toEqual(['alex', 'blair', 'casey']);
    expect(listOf('accounts', 'users').find(({ name }) => name === 'blair')?.isKept).toBe(true);
    // Under the same problem, what was seen and is gone now is gone. What was never seen since stays.
    save(partial(['alex']), daysLater(2));
    expect(names()).toEqual(['alex', 'blair']);
    save(complete, daysLater(3));
    expect(names()).toEqual(['alex', 'blair']);
    expect(allChanges()).toMatchObject([{ name: 'casey', kind: 'returned' }]);
  });
});

describe('an incomplete answer', () => {
  it('keeps a value that it leaves empty, and says that it could not be read', () => {
    const versions = (docker: string | null, problems?: string[]) =>
      changed((audit) =>
        setAnswer(audit, 'software.versions', {
          status: problems ? 'partial' : 'known',
          value: { docker, tailscale: '1.90.0', pulse_agent: null },
          problems,
        }),
      );
    save(versions('29.1.3'), start);
    save(versions(null, ['docker did not answer']), daysLater(1));
    expect(versionsOf('software')).toHaveLength(1);
    const page = readSystemSection(database, { machineId, section: 'software' }, timeZone);
    expect(page?.values).toContainEqual({ key: 'docker', title: 'Docker', text: '29.1.3' });
    expect(page?.notes.join()).toMatch(/Docker.* could not be read since Nov 3.*docker did not answer/);
    save(versions(null), daysLater(2));
    expect(allChanges()).toMatchObject([{ name: 'Docker', changes: [{ before: '29.1.3', after: 'Not installed' }] }]);
  });

  it('keeps the source of a package that it leaves empty', () => {
    save(createFullAudit(), start);
    save(
      changed((audit) => {
        const packages = valueOf<{ source: string | null }[]>(audit, 'software.packages');
        setAnswer(audit, 'software.packages', {
          status: 'partial',
          value: packages.map((item) => ({ ...item, source: null })),
          problems: ['apt-cache timed out'],
        });
      }),
      daysLater(1),
    );
    expect(allChanges()).toEqual([]);
  });

  it('keeps a rule that it leaves out in its place', () => {
    save(createFullAudit(), start);
    save(
      changed((audit) => {
        const value = valueOf<{ rules: unknown[] }>(audit, 'firewall.ufw_rules');
        expect(value.rules.length).toBeGreaterThan(2);
        value.rules.splice(1, 1);
        setAnswer(audit, 'firewall.ufw_rules', { status: 'partial', value, problems: ['a rule could not be read'] });
      }),
      daysLater(1),
    );
    expect(allChanges()).toEqual([]);
    expect(
      listOf('firewall', 'rules')
        .map(({ isKept }) => isKept)
        .slice(0, 3),
    ).toEqual([false, true, false]);
  });

  it('is not taken for a reading when nothing is in it, and the changes say since when each section is known', () => {
    const early = changed((audit) => {
      for (const check of Object.keys(audit.sections.software ?? {})) {
        setAnswer(audit, `software.${check}`, { status: 'unknown', reason: 'timed out' });
      }
    });
    save(early, start);
    expect(versionsOf('software')).toEqual([]);
    expect(readSystemOverview(database, machineId).find(({ section }) => section === 'software')?.seenAt).toBeNull();
    save(createFullAudit(), daysLater(2));
    const { knownSince, changes } = readSystemChanges(
      database,
      { machineId, from: '2026-11-03', to: '2026-11-05' },
      timeZone,
    );
    expect(changes).toEqual([]);
    expect(knownSince).toEqual([{ at: expect.stringContaining('Nov 4'), titles: ['Software'] }]);
    const whole = readSystemChanges(database, { machineId, from: '2026-11-01', to: '2026-11-02' }, timeZone);
    expect(whole.knownSince).toMatchObject([
      { at: expect.stringContaining('Nov 2') },
      { at: expect.stringContaining('Nov 4'), titles: ['Software'] },
    ]);
    const earlier = readSystemChanges(database, { machineId, from: '2026-10-01', to: '2026-10-10' }, timeZone);
    expect(earlier.knownSince).toHaveLength(2);
  });

  it('shows a change of what an older fleet-audit did not give, also from before it was known', () => {
    const withOptions = (options: string[] | null, zone: string | null) =>
      changed((audit) => {
        const [first] = valueOf<Record<string, unknown>[]>(audit, 'hardware.filesystems');
        if (first && options) first.options = options;
        else delete first?.options;
        if (zone) setAnswer(audit, 'system.timezone', { status: 'known', value: { name: zone } });
        else delete audit.sections.system?.timezone;
      });
    save(withOptions(null, null), start);
    save(withOptions(['rw'], 'UTC'), daysLater(1));
    save(withOptions(['rw', 'noexec'], 'Europe/Paris'), daysLater(2));
    expect(allChanges().filter(({ section }) => section === 'filesystems' || section === 'system')).toMatchObject([
      { name: 'Timezone', kind: 'changed', changes: [{ before: 'UTC', after: 'Europe/Paris' }] },
      { kind: 'changed', changes: [{ label: 'Options', before: 'rw', after: 'rw, noexec' }] },
    ]);
  });

  it('says nothing about what an older fleet-audit did not give', () => {
    save(
      changed((audit) => {
        for (const item of valueOf<Record<string, unknown>[]>(audit, 'hardware.filesystems')) delete item.options;
      }),
      start,
    );
    save(createFullAudit(), daysLater(1));
    expect(changesBetween('2026-11-01', '2026-11-30').filter(({ section }) => section === 'filesystems')).toEqual([]);
  });
});

describe('what changes all the time', () => {
  const withContainers = (
    containers: { name: string; state: string; policy?: string; address?: string }[],
    answer: { status: string; problems?: string[]; reason?: string } = { status: 'known' },
  ) =>
    changed((audit) => {
      const [web] = valueOf<Record<string, unknown>[]>(audit, 'containers.containers');
      const listed = containers.map(({ name, state, policy = 'always' }) => ({
        ...web,
        name,
        state,
        restart_policy: policy,
        swarm_service: null,
        ports: [],
      }));
      const ports = containers
        .filter(({ state }) => state === 'running')
        .map(({ name, address = '0.0.0.0' }) => ({
          container: name,
          image: 'example',
          protocol: 'tcp',
          address,
          port: name === 'web' ? 8080 : 5432,
          container_port: 80,
          scope: 'any',
        }));
      setAnswer(audit, 'containers.containers', { value: listed, ...answer });
      setAnswer(audit, 'exposure.container_ports', { status: 'known', value: { containers: ports, services: [] } });
    });
  const portChanges = () =>
    allChanges()
      .filter(({ section }) => section === 'open_ports')
      .map(({ kind, name }) => `${kind} ${name}`)
      .toSorted();

  it('keeps only the ports of the containers that are down', () => {
    save(
      withContainers([
        { name: 'web', state: 'running' },
        { name: 'db', state: 'running' },
      ]),
      start,
    );
    save(
      withContainers([
        { name: 'web', state: 'exited' },
        { name: 'db', state: 'running', address: '127.0.0.1' },
      ]),
      daysLater(1),
    );
    expect(portChanges()).toEqual(['added 127.0.0.1:5432 → 80/tcp', 'removed 0.0.0.0:5432 → 80/tcp']);
    expect(listOf('open_ports', 'containerPorts').map(({ name }) => name)).toContain('0.0.0.0:8080 → 80/tcp');
  });

  it.each([
    { status: 'partial', problems: ['one container did not answer'] },
    { status: 'unknown', reason: 'timed out' },
  ])('keeps the ports when the containers are $status', (answer) => {
    save(withContainers([{ name: 'web', state: 'running' }]), start);
    save(withContainers([{ name: 'web', state: 'exited' }], answer), daysLater(1));
    save(withContainers([{ name: 'web', state: 'running' }]), daysLater(2));
    expect(versionsOf('open_ports')).toHaveLength(1);
  });

  it('does not wait for a container that Docker does not start again', () => {
    save(withContainers([{ name: 'job', state: 'running', policy: 'on-failure' }]), start);
    save(withContainers([{ name: 'job', state: 'exited', policy: 'on-failure' }]), daysLater(1));
    expect(portChanges()).toEqual(['removed 0.0.0.0:5432 → 80/tcp']);
    expect(readSystemSection(database, { machineId, section: 'open_ports' }, timeZone)?.notes).toEqual([]);
  });

  describe('a port of a container from 32768 to 60999', () => {
    const withPort = (
      port: number,
      requested: number | null | undefined,
      answer: { status: string; value?: unknown; problems?: string[]; reason?: string } = { status: 'known' },
    ) =>
      changed((audit) => {
        const [web] = valueOf<Record<string, unknown>[]>(audit, 'containers.containers');
        const published = { protocol: 'tcp', address: '0.0.0.0', port, container_port: 80 };
        const container = {
          ...web,
          name: 'web',
          state: 'running',
          restart_policy: 'always',
          swarm_service: null,
          ports: [{ ...published, ...(requested !== undefined && { requested_port: requested }) }],
        };
        setAnswer(audit, 'containers.containers', { value: [container], ...answer });
        const listed = { ...published, container: 'web', image: 'example', scope: 'any' };
        setAnswer(audit, 'exposure.container_ports', {
          status: 'known',
          value: { containers: [listed], services: [] },
        });
      });

    it('makes a version when the owner moved it', () => {
      save(withPort(40_000, 40_000), start);
      save(withPort(41_000, 41_000), daysLater(1));
      expect(portChanges()).toEqual(['added 0.0.0.0:41000 → 80/tcp', 'removed 0.0.0.0:40000 → 80/tcp']);
      expect(allChanges().find(({ section }) => section === 'containers')?.changes).toEqual([
        { label: 'Ports', before: '0.0.0.0:40000 → 80/tcp', after: '0.0.0.0:41000 → 80/tcp' },
      ]);
    });

    it.each([null, undefined])('makes none when Docker moved it, and requested_port is %s', (requested) => {
      save(withPort(40_000, requested), start);
      const before = countVersions();
      save(withPort(41_000, requested), daysLater(1));
      expect(countVersions()).toBe(before);
      expect(listOf('open_ports', 'containerPorts')[0]?.facts).toContainEqual({ label: 'Port now', text: '41000' });
    });

    it.each([
      { status: 'unknown', reason: 'timed out' },
      { status: 'partial', value: [], problems: ['web did not answer'] },
    ])('makes none while the containers are $status, so that nobody knows who chose it', (answer) => {
      save(withPort(40_000, 40_000), start);
      const before = versionsOf('open_ports').length;
      save(withPort(40_000, 40_000, answer), daysLater(1));
      save(withPort(40_000, 40_000), daysLater(2));
      expect(versionsOf('open_ports')).toHaveLength(before);
      expect(listOf('open_ports', 'containerPorts').map(({ name }) => name)).toEqual(['0.0.0.0:40000 → 80/tcp']);
    });
  });

  it('makes no version of the open ports while Docker restarts', () => {
    type Docker = 'running' | 'starting' | 'stopped';
    const withPorts = (docker: Docker, port: number) =>
      changed((audit) => {
        const [web] = valueOf<Record<string, unknown>[]>(audit, 'containers.containers');
        const isRunning = docker === 'running';
        const published = [8080, port].map((number) => ({
          protocol: 'tcp',
          address: '0.0.0.0',
          port: number,
          container_port: 80,
        }));
        const container = {
          ...web,
          name: 'web',
          state: isRunning ? 'running' : 'exited',
          restart_policy: 'always',
          swarm_service: null,
          ports: isRunning ? published : [],
        };
        const unknown = { status: 'unknown', reason: 'Docker does not run' };
        const isStopped = docker === 'stopped';
        setAnswer(audit, 'containers.containers', isStopped ? unknown : { status: 'known', value: [container] });
        const containers = isRunning
          ? published.map((item) => ({ ...item, container: 'web', image: 'nginx', scope: 'any' }))
          : [];
        setAnswer(
          audit,
          'exposure.container_ports',
          isStopped ? unknown : { status: 'known', value: { containers, services: [] } },
        );
        if (!isRunning) return;
        const proxy = {
          program: 'docker-proxy',
          executable: '/usr/bin/docker-proxy',
          user: 'root',
          unit: 'docker.service',
        };
        valueOf<unknown[]>(audit, 'exposure.listening').push(
          ...published.map(({ protocol, address, port: number }) => ({
            protocol,
            address,
            interface: null,
            port: number,
            scope: 'any',
            processes: [proxy],
          })),
        );
      });
    save(withPorts('running', 39_001), start);
    const before = countVersions();
    save(withPorts('stopped', 0), daysLater(1));
    save(withPorts('starting', 0), daysLater(2));
    save(withPorts('running', 40_001), daysLater(3));
    expect(countVersions()).toBe(before);
    const ports = listOf('open_ports', 'containerPorts');
    expect(ports.map(({ name }) => name).toSorted()).toEqual([
      '0.0.0.0:8080 → 80/tcp',
      'a port that Docker chooses → 80/tcp',
    ]);
    expect(ports.flatMap(({ facts }) => facts)).toContainEqual({ label: 'Port now', text: '40001' });
  });

  it('makes no version of a restart of Docker or of a program', () => {
    const withDocker = (isAfter: boolean) =>
      changed((audit) => {
        const [web] = valueOf<Record<string, unknown>[]>(audit, 'containers.containers');
        const port = isAfter ? 40_001 : 39_001;
        const task = (name: string, state: string, image: string) => ({
          ...web,
          name,
          state,
          image_id: image,
          ports: [{ protocol: 'tcp', address: '0.0.0.0', port, container_port: 80 }],
          networks: isAfter ? ['proxy', 'bridge'] : ['bridge', 'proxy'],
          swarm_service: 'shop',
        });
        const containers = [web, task(`shop.1.${isAfter ? 'new' : 'old'}`, 'running', 'sha256:2')];
        if (isAfter) containers.unshift(task('shop.1.old', 'exited', 'sha256:1'));
        setAnswer(audit, 'containers.containers', { status: 'known', value: containers });
        const link = { hardware_address: `02:00:00:00:00:0${isAfter ? 2 : 3}`, is_up: isAfter, megabits_per_second: 1 };
        valueOf<unknown[]>(audit, 'network.interfaces').push(
          { ...link, name: `veth${isAfter ? 'abc' : 'def'}` },
          { ...link, name: 'docker0' },
        );
        valueOf<unknown[]>(audit, 'exposure.listening').push({
          protocol: 'tcp',
          address: '127.0.0.1',
          interface: null,
          port,
          scope: 'loopback',
          processes: [{ program: 'containerd', user: 'root', unit: 'containerd.service' }],
        });
      });
    save(withDocker(false), start);
    const before = countVersions();
    save(withDocker(true), daysLater(1));
    // While it restarts, nothing runs.
    save(
      changed((audit) => {
        const containers = valueOf<Record<string, unknown>[]>(withDocker(true), 'containers.containers');
        for (const container of containers) Object.assign(container, { state: 'exited', ports: [], networks: [] });
        Object.assign(audit.sections, withDocker(true).sections);
        setAnswer(audit, 'containers.containers', { status: 'known', value: containers });
      }),
      daysLater(2),
    );
    expect(countVersions()).toBe(before);
    expect(listOf('open_ports', 'listening').flatMap(({ facts }) => facts)).toContainEqual({
      label: 'Port now',
      text: '40001',
    });
  });

  it('keeps a port that others reach exact, also a high one', () => {
    const listen = (port: number) =>
      changed((audit) =>
        valueOf<unknown[]>(audit, 'exposure.listening').push({
          protocol: 'tcp',
          address: '0.0.0.0',
          interface: null,
          port,
          scope: 'any',
          processes: [{ program: 'game', user: 'root', unit: null }],
        }),
      );
    save(listen(40_000), start);
    save(listen(40_001), daysLater(1));
    expect(allChanges().map(({ kind }) => kind)).toEqual(['added', 'removed']);
  });

  it('ignores a clock that was set right, and shows a restart', () => {
    const startedAt = (moment: string) =>
      changed((audit) => setAnswer(audit, 'system.last_start', { status: 'known', value: { started_at: moment } }));
    save(startedAt('2026-11-01T00:00:00Z'), start);
    save(startedAt('2026-11-01T00:00:04Z'), daysLater(1));
    expect(versionsOf('system')).toHaveLength(1);
    save(startedAt('2026-11-04T00:00:00Z'), daysLater(2));
    expect(allChanges()).toMatchObject([{ name: 'Last start', kind: 'changed' }]);
  });
});

describe('the versions', () => {
  it('stores older ones as differences, and gives them back whole', () => {
    const versions = Array.from({ length: 6 }, (_, index) =>
      changed((audit) => {
        const packages = Array.from({ length: 400 }, (_unused, number) => ({
          name: `package-${number}`,
          version: number === index * 7 ? `2.${index}` : '1.0',
          architecture: 'amd64',
          source: 'Ubuntu',
        }));
        setAnswer(audit, 'software.packages', { status: 'known', value: packages.slice(index) });
      }),
    );
    versions.forEach((audit, index) => save(audit, daysLater(index)));
    const rows = versionsOf('software');
    expect(rows).toHaveLength(6);
    const sizes = rows.map(({ data }) => JSON.stringify(data).length);
    expect(sizes.at(-1)).toBeGreaterThan(20_000);
    expect(Math.max(...sizes.slice(0, -1))).toBeLessThan(700);
    versions.forEach((audit, index) => {
      const expected = valueOf<{ name: string; version: string }[]>(audit, 'software.packages');
      const day = daysLater(index).toISOString().slice(0, 10);
      const found = listOf('software', 'packages', day);
      expect(found).toHaveLength(expected.length);
      expect(new Map(found.map(({ name, facts }) => [name, facts[0]?.text]))).toEqual(
        new Map(expected.map(({ name, version }) => [name, version])),
      );
    });
  });

  it('gives back lists that were turned around, repeated or replaced', () => {
    const older: SectionData = { list: [1, 2, 2, { a: 1 }, 5], same: ['x'], gone: 'old', other: null };
    const newer: SectionData = { list: [5, { a: 1 }, 2, 1, 9], same: ['x'], other: 'new', added: 1 };
    const filler = Array.from({ length: 50 }, (_, index) => `item ${index}`);
    older.long = filler;
    newer.long = filler;
    const short = shortenVersion(older, newer);
    expect(short).toHaveProperty('difference');
    expect(restoreVersion(short, newer)).toEqual(older);
  });

  it('takes two answers of the same moment as one, and ignores one that was overtaken', () => {
    const one = createFullAudit();
    const other = changed(addUser);
    save(one, start);
    save(
      changed((audit) => addUser(audit, 'casey')),
      daysLater(1),
    );
    save(other, daysLater(1));
    expect(versionsOf('accounts')).toHaveLength(2);
    expect(listOf('accounts', 'users', '2026-11-02').map(({ name }) => name)).toEqual(['alex', 'root', 'sync']);
    expect(allChanges()).toMatchObject([{ name: 'blair', kind: 'added' }]);
    save(one, daysLater(1));
    expect(versionsOf('accounts')).toHaveLength(1);
    save(other, daysLater(-1));
    expect(allChanges()).toEqual([]);
  });

  it('tells two cron jobs with the same command apart', () => {
    const job = (schedule: string) => ({ file: '/etc/crontab', user: 'root', schedule, command: 'backup' });
    const withJobs = (...schedules: string[]) =>
      changed((audit) => setAnswer(audit, 'schedules.cron_jobs', { status: 'known', value: schedules.map(job) }));
    save(withJobs('0 1 * * *', '0 2 * * *'), start);
    save(withJobs('0 2 * * *'), daysLater(1));
    expect(allChanges()).toMatchObject([
      { kind: 'removed', facts: expect.arrayContaining([{ label: 'Schedule', text: '0 1 * * *' }]) },
    ]);
  });

  it('removes those that ended more than a year ago, and never the present one', () => {
    save(createFullAudit(), start);
    save(changed(addUser), daysLater(10));
    save(createFullAudit(), daysLater(20));
    const other = prepareOther();
    save(createFullAudit(), start, other);
    const software = versionsOf('software');
    database.transaction((transaction) => removeOldVersions(transaction, machineId, daysLater(380)));
    expect(versionsOf('accounts')).toHaveLength(2);
    expect(listOf('accounts', 'users', '2026-11-13').map(({ name }) => name)).toContain('blair');
    database.transaction((transaction) => removeOldVersions(transaction, machineId, daysLater(1000)));
    expect(versionsOf('accounts')).toHaveLength(1);
    expect(versionsOf('software')).toEqual(software);
    expect(readSystemOverview(database, other).every(({ seenAt }) => seenAt)).toBe(true);
  });
});

const prepareOther = () => {
  const row = database.select().from(machine).get();
  if (!row) throw new Error('There is a machine');
  return database
    .insert(machine)
    .values({
      kind: 'vps',
      name: 'copper',
      lifecycle: 'active',
      primaryRoleId: row.primaryRoleId,
      locationId: row.locationId,
    })
    .returning()
    .get().id;
};

describe('a machine that wants to do harm', () => {
  it('cannot name something that every object has', () => {
    save(
      changed((audit) => {
        for (const address of valueOf<{ scope: string }[]>(audit, 'network.addresses')) address.scope = 'constructor';
        for (const socket of valueOf<{ scope: string }[]>(audit, 'exposure.listening')) socket.scope = 'toString';
      }),
      start,
    );
    expect(listOf('network', 'addresses')[0]?.facts).toContainEqual({ label: 'Reach', text: 'constructor' });
    expect(listOf('open_ports', 'listening')[0]?.facts).toContainEqual({ label: 'Reach', text: 'toString' });
    expect(describeLevel('constructor')).toBe('constructor');
  });

  it('cuts long text and takes out what cannot be seen', () => {
    save(
      changed((audit) => {
        addUser(audit, '<img src=x onerror=alert(1)>');
        addUser(audit, `blair\u202Egnp.exe\u0000`);
        addUser(audit, `${'x'.repeat(1099)}😀${'y'.repeat(500_000)}`);
      }),
      start,
    );
    const names = listOf('accounts', 'users').map(({ name }) => name);
    expect(names).toContain('<img src=x onerror=alert(1)>');
    expect(names).toContain('blair\uFFFDgnp.exe\uFFFD');
    expect(Math.max(...names.map((name) => name.length))).toBeLessThan(1200);
  });

  it('keeps no more than some items and some history', () => {
    const random = (seed: number) =>
      changed((audit) =>
        setAnswer(audit, 'software.packages', {
          status: 'known',
          value: Array.from({ length: 12_000 }, (_, number) => ({
            name: `package-${seed}-${number}`,
            version: 'x'.repeat(100),
            architecture: 'amd64',
            source: null,
          })),
        }),
      );
    for (let index = 0; index < 6; index++) save(random(index), daysLater(index));
    expect(listOf('software', 'packages')).toHaveLength(10_000);
    expect(readSystemSection(database, { machineId, section: 'software' }, timeZone)?.notes.join()).toContain('10000');
    const older = versionsOf('software').slice(0, -1);
    expect(older.reduce((total, { data }) => total + JSON.stringify(data).length, 0)).toBeLessThan(5 * 1024 ** 2);
    expect(older.length).toBeGreaterThan(0);
  });
});

describe('the search', () => {
  it('finds the machines with a package and a version, and other things', () => {
    save(createFullAudit(), start);
    const other = prepareOther();
    save(
      changed((audit) => {
        const [first] = valueOf<{ version: string }[]>(audit, 'software.packages');
        if (first) first.version = '3.5.0';
        addUser(audit);
      }),
      start,
      other,
    );
    const found = (text: string) =>
      searchSystemDetails(database, text).findings.map(({ name, machines }) => [
        name,
        machines.map(({ name: of }) => of),
      ]);
    expect(found('OpenSSL 3.0.13')).toEqual([['openssl', ['atlas']]]);
    expect(found('openssl')).toHaveLength(2);
    expect(found('docker-ce')[0]).toEqual(['docker-ce', ['atlas', 'copper']]);
    expect(found('blair')).toEqual([['blair', ['copper']]]);
    expect(found('openss%')).toEqual([]);
    expect(searchSystemDetails(database, 'nothing-like-this')).toEqual({ findings: [], total: 0 });
  });

  it('does not find what is gone', () => {
    save(changed(addUser), start);
    save(createFullAudit(), daysLater(1));
    expect(searchSystemDetails(database, 'blair').total).toBe(0);
  });
});

it.each([
  ['2026-12-31', '2026-12-31T06:00:00.000Z', '2027-01-01T06:00:00.000Z'],
  // The clocks go forward and back.
  ['2026-03-08', '2026-03-08T06:00:00.000Z', '2026-03-09T05:00:00.000Z'],
  ['2026-11-01', '2026-11-01T05:00:00.000Z', '2026-11-02T06:00:00.000Z'],
])('knows when %s begins and ends', (day, first, last) => {
  expect(startOfDay(day, timeZone).toISOString()).toBe(first);
  expect(endOfDay(day, timeZone).toISOString()).toBe(last);
});

it.each([
  ['America/Havana', '2026-03-08', '2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z'],
  ['America/Santiago', '2026-09-06', '2026-09-06T04:00:00.000Z', '2026-09-07T03:00:00.000Z'],
  ['Pacific/Auckland', '2026-12-31', '2026-12-30T11:00:00.000Z', '2026-12-31T11:00:00.000Z'],
])('knows when a day begins in %s, where midnight can be left out', (zone, day, first, last) => {
  expect(startOfDay(day, zone).toISOString()).toBe(first);
  expect(endOfDay(day, zone).toISOString()).toBe(last);
});
