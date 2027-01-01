import { eq } from 'drizzle-orm';
import type { Database, Transaction } from '../src/server/database/connection';
import {
  integrationLink,
  checkResult,
  event,
  expectedState,
  incident,
  location,
  machine,
  machineAddress,
  monitor,
  monitorResult,
  monitorState,
  provider,
  role,
  service,
  systemDetails,
} from '../src/server/database/schema';
import { saveContainers } from '../src/server/services/containerReadings';
import type { CheckKey, DiskSection, FilesystemSection } from '../src/shared';

const gigabyte = 1024 ** 3;
const megabyte = 1024 ** 2;

const partition = { typeName: null, label: null, isEncrypted: false, group: null, mounts: [] };
const exampleDisks: DiskSection = {
  disks: [
    {
      device: 'vda',
      sizeBytes: 80 * gigabyte,
      type: 'virtual',
      transport: 'virtio',
      model: null,
      serial: null,
      mounts: ['/', '/boot'],
      volumes: [
        { ...partition, name: 'vda1', sizeBytes: 79 * gigabyte, filesystemType: 'ext4', mounts: ['/'] },
        { ...partition, name: 'vda14', sizeBytes: 4 * megabyte, filesystemType: null, typeName: 'BIOS boot' },
        { ...partition, name: 'vda16', sizeBytes: 913 * megabyte, filesystemType: 'ext4', mounts: ['/boot'] },
      ],
    },
  ],
  groups: [],
};
const exampleFilesystems: FilesystemSection = {
  filesystems: [
    {
      type: 'ext4',
      mounts: ['/'],
      isReadOnly: false,
      space: { sizeBytes: 77 * gigabyte, usedBytes: 21 * gigabyte, freeBytes: 56 * gigabyte },
    },
    {
      type: 'ext4',
      mounts: ['/boot'],
      isReadOnly: false,
      space: { sizeBytes: 880 * megabyte, usedBytes: 117 * megabyte, freeBytes: 701 * megabyte },
    },
  ],
};

/** One that is down over IPv6 and up over IPv4. */
function addSampleMonitors(transaction: Transaction, machineId: string, now: Date) {
  const hour = 3_600_000;
  const { id: monitorId } = transaction
    .insert(monitor)
    .values({
      name: 'Photo library',
      machineId,
      type: 'http',
      target: 'https://photos.example.dev/',
      reach: 'internet',
      expectedStatus: ['200-299'],
    })
    .returning({ id: monitor.id })
    .get();
  const row = { monitorId, checkedAt: now };
  const up = { ...row, addressFamily: 'ipv4' as const };
  const down = { ...row, addressFamily: 'ipv6' as const };
  const problem = 'It answered with 502';
  const certificateExpiresAt = new Date(now.getTime() + 60 * 24 * hour);
  transaction
    .insert(monitorState)
    .values([
      { ...up, state: 'up', stateSince: new Date(now.getTime() - 48 * hour), certificateExpiresAt },
      { ...down, state: 'down', stateSince: now, failuresInARow: 2, locationsFailing: ['atlas'] },
    ])
    .run();
  transaction
    .insert(monitorResult)
    .values([
      { ...up, fromMachineId: machineId, ok: true, statusCode: 200, responseMs: 84 },
      { ...down, fromMachineId: machineId, ok: false, statusCode: 502, error: problem },
    ])
    .run();
  transaction
    .insert(incident)
    .values({ monitorId, addressFamily: 'ipv6', startedAt: now, locationsFailing: ['atlas'], cause: problem })
    .run();
}

/** One that runs, one that runs in part, and a container that nobody manages. */
function addSampleServices(transaction: Transaction, machineId: string, now: Date) {
  const dokployServerId = 'sample-server';
  transaction
    .insert(integrationLink)
    .values({ machineId, integration: 'dokploy', externalId: dokployServerId, matchMethod: 'manual' })
    .run();
  const common = {
    machineId,
    source: 'dokploy' as const,
    dokployServerId,
    project: 'Family',
    environment: 'production',
  };
  const seen = { placedAt: now, domainsReadAt: now, lastSeenAt: now, lastDeployedAt: now, lastDeployStatus: 'done' };
  transaction
    .insert(service)
    .values([
      {
        ...common,
        ...seen,
        externalId: 'photos',
        name: 'Photo library',
        appName: 'family-photos-a1b2c3',
        type: 'application',
        domains: ['photos.example.dev'],
      },
      { ...common, ...seen, externalId: 'tools', name: 'Tools', appName: 'family-tools-d4e5f6', type: 'compose' },
    ])
    .run();
  const container = { project: null, swarmService: null, isRunning: true, cpuPercent: 0.4, memoryBytes: 90 * megabyte };
  const tools = { ...container, project: 'family-tools-d4e5f6' };
  saveContainers(transaction, machineId, {
    seenAt: now.toISOString(),
    isComplete: true,
    containers: [
      { ...container, name: 'family-photos-a1b2c3.1.example', swarmService: 'family-photos-a1b2c3' },
      { ...tools, name: 'family-tools-d4e5f6-web-1' },
      { ...tools, name: 'family-tools-d4e5f6-cache-1', isRunning: false, cpuPercent: null, memoryBytes: null },
      { ...container, name: 'cache-by-hand' },
      { ...container, name: 'dokploy-traefik' },
    ],
  });
}

/** One of each kind: something new, a list that nobody has looked at, one that cannot run, one that nobody can try and one that is right. */
function addSampleChecks(transaction: Transaction, machineId: string, now: Date) {
  const row = (checkKey: CheckKey, values: object = {}, actual: object = {}) => ({
    machineId,
    checkKey,
    status: 'ok' as const,
    severity: 'critical' as const,
    firstSeenAt: now,
    checkedAt: now,
    actual: { items: [], problem: null, notChecked: null, isReviewed: true, ...actual },
    differences: [],
    ...values,
  });
  const user = { id: 'user|sam', value: 'sam, number 1002, with a password' };
  transaction
    .insert(checkResult)
    .values([
      row(
        'accounts_logins',
        {
          status: 'changed',
          differences: [
            {
              id: user.id,
              severity: 'critical',
              expected: null,
              actual: user.value,
              firstSeenAt: now.toISOString(),
              meaning:
                'This user can log in, and gets /bin/bash. Somebody may have broken in, so look at the machine before you change anything.',
            },
          ],
        },
        { items: [user] },
      ),
      row(
        'ssh_keys',
        { status: 'unknown' },
        { items: [{ id: 'key|example', value: 'alex: ssh-ed25519 SHA256:example' }], isReviewed: false },
      ),
      row(
        'services_clock',
        { status: 'unknown', severity: 'warning', unknownSince: now },
        { problem: 'services.clock: no answer' },
      ),
      row('ssh_public_ports', { status: 'unknown' }, { notChecked: 'Not tried from outside: IPv4 192.0.2.10' }),
      row('firewall_on'),
      row('hostname', { severity: 'warning' }),
    ])
    .run();
  transaction
    .insert(expectedState)
    .values({ machineId, checkKey: 'accounts_logins', expected: { items: [] }, setBy: 'setup' })
    .run();
}

/**
 * Made-up machines for development and for the browser tests. Needs the first roles and locations. Does nothing when
 * there are machines already.
 */
export function addSampleData(database: Database) {
  database.transaction((transaction) => {
    if (transaction.select({ id: machine.id }).from(machine).limit(1).get()) {
      return;
    }
    const hosting = transaction
      .insert(provider)
      .values({ name: 'Example Hosting', website: 'https://hosting.example.dev' })
      .returning()
      .get();
    const findRole = (code: string) => transaction.select().from(role).where(eq(role.code, code)).get()?.id;
    const newYork = transaction
      .update(location)
      .set({ inUse: true })
      .where(eq(location.unlocode, 'US NYC'))
      .returning()
      .get();

    const [central] = transaction
      .insert(machine)
      .values([
        {
          name: 'atlas',
          primaryRoleId: findRole('mgt'),
          locationId: newYork.id,
          sequence: 1,
          identifier: 'mgt01.nyc',
          kind: 'vps',
          isCentral: true,
          lifecycle: 'active',
          providerId: hosting.id,
          purpose: 'Runs Fleet',
          tailnetName: 'atlas.example-tailnet.ts.net',
          os: 'Ubuntu 24.04.5 LTS',
          arch: 'x86_64',
          virtualization: 'kvm',
          threads: 2,
          cpuModel: 'Example Processor',
          ramMb: 3915,
          disks: [{ device: 'vda', sizeGb: 80, type: 'virtual', mounts: ['/', '/boot'], raidMembership: null }],
          diskTotalGb: 78,
          specsSource: 'detected',
          specsDetectedAt: new Date(),
        },
        {
          name: 'copper',
          primaryRoleId: findRole('app'),
          locationId: newYork.id,
          sequence: 1,
          identifier: 'app01.nyc',
          kind: 'vps',
          lifecycle: 'awaiting_ip',
          providerId: hosting.id,
          purpose: 'Photo library',
          acceptsNewServices: true,
        },
        { kind: 'dedicated', providerId: hosting.id, productName: 'Example Server 64' },
      ])
      .returning()
      .all();
    if (!central) return;
    const now = new Date();
    const detected = {
      machineId: central.id,
      isPrimary: true,
      source: 'detected' as const,
      interface: 'eth0',
      firstSeenAt: now,
      lastSeenAt: now,
    };
    const lookedUp = { reverseLookedUpAt: now };
    transaction
      .insert(machineAddress)
      .values([
        {
          ...detected,
          address: '192.0.2.10',
          family: 'ipv4',
          scope: 'public',
          ...lookedUp,
          reverseNames: ['atlas.example.dev'],
        },
        {
          ...detected,
          address: '2001:db8::10',
          family: 'ipv6',
          scope: 'public',
          prefix: 64,
          ...lookedUp,
          reverseNames: [],
        },
        { ...detected, address: '100.64.0.10', family: 'ipv4', scope: 'tailnet', interface: 'tailscale0' },
        {
          ...detected,
          address: '10.20.0.2',
          family: 'ipv4',
          scope: 'private',
          interface: 'eth1',
          evidence: 'cloud_init_private',
        },
        {
          ...detected,
          address: '10.10.0.5',
          family: 'ipv4',
          scope: 'private',
          evidence: 'cloud_init_anchor',
          isPrimary: false,
        },
      ])
      .run();
    const seen = { machineId: central.id, hash: 'example', firstSeenAt: now, lastSeenAt: now };
    transaction
      .insert(systemDetails)
      .values([
        { ...seen, section: 'disks', data: exampleDisks },
        { ...seen, section: 'filesystems', data: exampleFilesystems },
      ])
      .run();
    addSampleChecks(transaction, central.id, now);
    addSampleMonitors(transaction, central.id, now);
    addSampleServices(transaction, central.id, now);
    transaction
      .insert(event)
      .values({
        machineId: central.id,
        type: 'machine_added',
        message: 'Registered as atlas (mgt01.nyc), the machine that Fleet runs on',
        actor: 'owner@example.dev',
      })
      .run();
  });
}
