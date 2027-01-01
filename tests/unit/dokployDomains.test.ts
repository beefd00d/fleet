import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { dnsRecord, domain, machineAddress, monitor, service } from '../../src/server/database/schema';
import { machineNamePurpose } from '../../src/server/dns/machineNames';
import { suggestRecords } from '../../src/server/dokploy/suggestRecords';
import { readMonitorChoices } from '../../src/server/uptime/readMonitorChoices';
import { createDatabase, prepareMachines } from '../testDatabase';

const now = new Date();
let database: Database;
let atlas: string;
let copper: string;
let domainId: string;

beforeEach(async () => {
  database = await createDatabase();
  const { addMachine } = prepareMachines(database);
  atlas = addMachine({ name: 'atlas', lifecycle: 'active' }).id;
  copper = addMachine({ name: 'copper', lifecycle: 'active' }).id;
  const seen = { family: 'ipv4', scope: 'public', source: 'entered', isPrimary: true, firstSeenAt: now } as const;
  database
    .insert(machineAddress)
    .values([
      { ...seen, machineId: atlas, address: '192.0.2.10' },
      { ...seen, machineId: copper, address: '192.0.2.20' },
    ])
    .run();
  domainId = addDomain('example.dev');
});

const addDomain = (name: string, lastSyncedAt: Date | null = now, managed = true) =>
  database.insert(domain).values({ name, provider: 'porkbun', managed, lastSyncedAt }).returning().get().id;
const serve = (machineId: string, domains: string[], name = 'shop') =>
  database
    .insert(service)
    .values({
      machineId,
      source: 'dokploy',
      externalId: `${name}-${machineId}`,
      name,
      type: 'application',
      domains,
      lastSeenAt: now,
    })
    .run();
type NewRecord = Partial<typeof dnsRecord.$inferInsert> & { name: string; content: string };
const addRecord = (record: NewRecord) =>
  database
    .insert(dnsRecord)
    .values({ domainId, type: 'A', owner: 'external', ...record })
    .returning()
    .get().id;
const suggested = () =>
  suggestRecords(database).map(({ host, machineName, present }) => [host, machineName, present?.machineName ?? null]);

describe('the records that Fleet suggests for the domains in Dokploy', () => {
  it('are for a name without a record, and for one that leads to another machine', () => {
    serve(atlas, ['Shop.example.dev', 'example.dev', 'blog.example.dev', 'right.example.dev']);
    const ofFleet = { owner: 'fleet', machineId: copper, addressMode: 'primary', reach: 'internet' } as const;
    const recordId = addRecord({ name: 'blog', content: '192.0.2.20', ...ofFleet });
    addRecord({ name: '', content: '192.0.2.20' });
    addRecord({ name: 'right', content: '192.0.2.10' });
    expect(suggestRecords(database)).toEqual([
      {
        host: 'shop.example.dev',
        domainName: 'example.dev',
        serviceName: 'shop',
        machineId: atlas,
        machineName: 'atlas',
        present: null,
      },
      // Fleet can edit only its own records.
      expect.objectContaining({
        host: 'example.dev',
        present: { machineName: 'copper', recordId: null, isAlias: false },
      }),
      expect.objectContaining({
        host: 'blog.example.dev',
        present: { machineName: 'copper', recordId, isAlias: false },
      }),
    ]);
  });

  it('follow aliases and wildcards as DNS does', () => {
    serve(atlas, [
      'a.example.dev',
      'b.example.dev',
      'c.example.dev',
      'x.apps.example.dev',
      'mail.apps.example.dev',
      '*.example.dev',
    ]);
    addRecord({ name: 'atlas', content: '192.0.2.10', purpose: machineNamePurpose });
    addRecord({ name: 'a', type: 'CNAME', content: 'atlas.example.dev.' });
    addRecord({ name: 'b', type: 'CNAME', content: 'shop.example.net' });
    addRecord({ name: 'c', type: 'CNAME', content: 'c.example.dev' });
    addRecord({ name: '*.apps', content: '192.0.2.10' });
    addRecord({ name: 'mail.apps', type: 'TXT', content: 'text' });
    // A record of its own, even of another type, keeps the wildcard away.
    expect(suggested()).toEqual([['mail.apps.example.dev', 'atlas', null]]);
  });

  it('are also for a name of which only some records are right, and say when it is an alias', () => {
    serve(atlas, ['half.example.dev', 'alias.example.dev']);
    addRecord({ name: 'half', content: '192.0.2.10' });
    addRecord({ name: 'half', content: '192.0.2.20' });
    addRecord({ name: 'copper', content: '192.0.2.20' });
    addRecord({ name: 'alias', type: 'CNAME', content: 'copper.example.dev' });
    expect(suggestRecords(database).map(({ host, present }) => [host, present])).toEqual([
      ['half.example.dev', { machineName: 'copper', recordId: null, isAlias: false }],
      ['alias.example.dev', { machineName: 'copper', recordId: null, isAlias: true }],
    ]);
  });

  it('are not for a name that another DNS server answers for', () => {
    addDomain('lab.example.dev', null, false);
    addRecord({ name: 'sub', type: 'NS', content: 'ns.example.net' });
    addRecord({ name: '', type: 'NS', content: 'ns.example.org' });
    serve(atlas, ['x.lab.example.dev', 'x.sub.example.dev', 'sub.example.dev', 'here.example.dev']);
    expect(suggested()).toEqual([['here.example.dev', 'atlas', null]]);
  });

  it('do not follow a wildcard past a name that exists', () => {
    serve(atlas, ['x.b.example.dev', 'x.c.example.dev']);
    addRecord({ name: '*', content: '192.0.2.10' });
    addRecord({ name: 'b', content: '192.0.2.10' });
    expect(suggested()).toEqual([['x.b.example.dev', 'atlas', null]]);
  });

  it('say nothing about a service behind another machine, a move, or an address of somebody else', () => {
    serve(atlas, ['proxied.example.dev', 'moving.example.dev', 'cdn.example.dev']);
    serve(copper, ['moving.example.dev']);
    addRecord({ name: 'proxied', content: '192.0.2.20', runsOnMachineId: atlas });
    addRecord({ name: 'moving', content: '192.0.2.20' });
    addRecord({ name: 'cdn', content: '203.0.113.5' });
    expect(suggested()).toEqual([]);
  });

  it('are only for domains that Fleet manages and has read, as the records are at the provider now', () => {
    addDomain('example.net', now, false);
    addDomain('example.org', null);
    serve(atlas, ['shop.example.net', 'shop.example.org', 'notexample.dev', 'gone.example.dev', 'moved.example.dev']);
    addRecord({ name: 'gone', content: '192.0.2.10', outside: { state: 'deleted' } });
    addRecord({
      name: 'moved',
      content: '192.0.2.10',
      outside: { state: 'changed', type: 'A', name: 'moved', content: '192.0.2.20', ttl: 600, prio: null },
    });
    expect(suggested()).toEqual([
      ['gone.example.dev', 'atlas', null],
      ['moved.example.dev', 'atlas', 'copper'],
    ]);
  });
});

describe('the monitors that Fleet suggests for the domains in Dokploy', () => {
  const names = () =>
    readMonitorChoices(database, 'alex').suggestions.map(({ name, machineName }) => [name, machineName]);

  it('are one for each name, also without a record, until something watches it', () => {
    serve(atlas, ['shop.example.dev', 'SHOP.example.dev', '*.example.dev', 'blog.example.dev', 'known.example.net']);
    serve(copper, ['blog.example.dev'], 'site');
    addRecord({ name: 'blog', content: '192.0.2.20' });
    database
      .insert(monitor)
      .values({ name: 'Known', reach: 'internet', type: 'http', target: 'http://known.example.net/health' })
      .run();
    expect(names()).toEqual([
      // DNS knows better than the list of services which of the two machines visitors reach.
      ['blog.example.dev', 'copper'],
      ['shop.example.dev', 'atlas'],
    ]);
    expect(readMonitorChoices(database, 'alex').suggestions[1]).toMatchObject({
      type: 'http',
      target: 'https://shop.example.dev/',
      reach: 'internet',
      machineId: atlas,
    });
  });
});
