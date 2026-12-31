import { describe, expect, it } from 'vitest';
import type { DnsRecordValues, PresentDnsRecord } from '../../src/server/integrations/dnsProvider';
import { planRecords, type ManagedRecord } from '../../src/server/dns/planRecords';

type Values = [type: string, name: string, content: string];
const valuesOf = ([type, name, content]: Values): DnsRecordValues => ({ type, name, content });
const presentRecord = (externalId: string, values: Values): PresentDnsRecord => ({
  ...valuesOf(values),
  externalId,
  ttl: 600,
  prio: null,
  note: '',
});
const ownRecord = (externalId: string, values: Values) =>
  ({ ...valuesOf(values), id: `row-${externalId}`, externalId, groupId: null }) as ManagedRecord;

interface Case {
  wanted: Values[];
  /** What Fleet saved, by the ID at the provider. */
  own?: Record<string, Values>;
  /** What is there, by ID. */
  there?: Record<string, Values>;
  untouchedTypes?: string[];
}

function plan({ wanted, own = {}, there = {}, untouchedTypes = [] }: Case) {
  const { records, alreadyRight } = planRecords({
    domain: 'example.dev',
    wanted: wanted.map(valuesOf),
    managed: Object.entries(own).map(([id, values]) => ownRecord(id, values)),
    present: Object.entries(there).map(([id, values]) => presentRecord(id, values)),
    untouchedTypes,
  });
  return {
    rows: records.map(({ outcome, type, present, wanted: value, change }) => [
      outcome,
      type,
      present,
      value,
      change?.action ?? null,
    ]),
    followed: alreadyRight.length,
  };
}

const target: Record<'A' | 'AAAA' | 'CNAME', Values> = {
  A: ['A', 'atlas', '192.0.2.10'],
  AAAA: ['AAAA', 'atlas', '2001:db8::10'],
  CNAME: ['CNAME', 'app01.nyc', 'atlas.example.dev'],
};
const other: Record<'A' | 'AAAA' | 'CNAME', Values> = {
  A: ['A', 'atlas', '192.0.2.99'],
  AAAA: ['AAAA', 'atlas', '2001:db8::99'],
  CNAME: ['CNAME', 'app01.nyc', 'elsewhere.example.com'],
};

describe.each(['A', 'AAAA', 'CNAME'] as const)('a wanted %s record', (type) => {
  const [wanted, wrong] = [target[type], other[type]];
  const [value, wrongValue] = [wanted[2], wrong[2]];
  it.each<[string, Omit<Case, 'wanted'>, unknown[][], number]>([
    ['is new', {}, [['create', type, null, value, 'create']], 0],
    ['is right', { own: { 1: wanted }, there: { 1: wanted } }, [['stay', type, value, value, null]], 0],
    ['has an old value', { own: { 1: wrong }, there: { 1: wrong } }, [['change', type, wrongValue, value, 'edit']], 0],
    ['is right from outside', { there: { 9: wanted } }, [['stay', type, value, value, null]], 0],
    ['is in the way', { there: { 9: wrong } }, [['conflict', type, wrongValue, value, null]], 0],
    [
      'was changed outside',
      { own: { 1: wanted }, there: { 1: wrong } },
      [['conflict', type, wrongValue, value, null]],
      0,
    ],
    [
      'was changed outside to the wanted value',
      { own: { 1: wrong }, there: { 1: wanted } },
      [['stay', type, value, value, null]],
      1,
    ],
    [
      'is old while another one from outside is right',
      { own: { 1: wrong }, there: { 1: wrong, 9: wanted } },
      [
        ['stay', type, value, value, null],
        ['remove', type, wrongValue, null, 'delete'],
      ],
      0,
    ],
    [
      'is right beside a wrong one from outside',
      { own: { 1: wanted }, there: { 1: wanted, 9: wrong } },
      [
        ['conflict', type, wrongValue, value, null],
        ['stay', type, value, value, null],
      ],
      0,
    ],
  ])('%s', (_, state, rows, followed) => {
    expect(plan({ wanted: [wanted], ...state })).toEqual({ rows, followed });
  });

  it.each<[string, Omit<Case, 'wanted'>, unknown[]]>([
    ['goes', { own: { 1: wanted }, there: { 1: wanted } }, ['remove', type, value, null, 'delete']],
    [
      'stays when it was changed outside',
      { own: { 1: wanted }, there: { 1: wrong } },
      ['stay', type, wrongValue, null, null],
    ],
    [
      'stays while its address is missing',
      { own: { 1: wanted }, there: { 1: wanted }, untouchedTypes: [type] },
      ['stay', type, value, value, null],
    ],
  ])('that is no longer wanted: %s', (_, state, row) => {
    expect(plan({ wanted: [], ...state }).rows).toEqual([row]);
  });
});

describe('planRecords', () => {
  it('never plans a change for a record that Fleet did not make', () => {
    const { records } = planRecords({
      domain: 'example.dev',
      wanted: Object.values(target).map(valuesOf),
      managed: [ownRecord('1', ['A', 'marble', '192.0.2.10'])],
      present: [
        // Fleet's own, but somebody gave it the wanted name.
        presentRecord('1', ['A', 'atlas', '192.0.2.99']),
        presentRecord('2', ['TXT', 'app01.nyc', 'something']),
        presentRecord('3', ['TXT', 'atlas', 'something']),
        presentRecord('4', ['MX', '', 'mail.example.com']),
      ],
      untouchedTypes: [],
    });
    const touched = records.flatMap(({ change }) => (change && change.action !== 'create' ? change.record : []));
    expect(touched).toEqual([]);
    expect(records.filter(({ outcome }) => outcome === 'conflict').map(({ type, name }) => [type, name])).toEqual([
      ['A', 'atlas'],
      ['TXT', 'app01.nyc'],
    ]);
  });

  it('makes the new names before the old ones go', () => {
    const { rows } = plan({
      wanted: [target.A, ['CNAME', 'sto01.nyc', 'atlas.example.dev']],
      own: { 1: target.A, 2: target.CNAME },
      there: { 1: target.A, 2: target.CNAME },
    });
    expect(rows.map(([outcome]) => outcome)).toEqual(['stay', 'create', 'remove']);
  });
});
