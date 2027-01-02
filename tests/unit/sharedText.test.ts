import { describe, expect, it } from 'vitest';
import { readGuide } from '../../src/components/guides/readGuide';
import { filterMachines, listFilterOptions, machineFilters } from '../../src/components/machines/machineFilters';
import type { MachineSummary } from '../../src/server/machines/listMachines';
import {
  formatReservedNames,
  listChanges,
  machineDetailsSchema,
  parseReservedNames,
  type MachineDetails,
} from '../../src/shared';

describe('parseReservedNames', () => {
  it('reads names with and without an identifier, and writes them back', () => {
    const { names, problems } = parseReservedNames('  Copper, app01.nyc \n\nmarble\n');
    expect(problems).toEqual([]);
    expect(names).toEqual([
      { name: 'copper', identifier: 'app01.nyc' },
      { name: 'marble', identifier: null },
    ]);
    expect(formatReservedNames(names)).toBe('copper app01.nyc\nmarble');
  });

  it('names the line of each problem', () => {
    const { problems } = parseReservedNames('-bad\ncopper wrong\ncopper app01.nyc extra\nmarble\nmarble');
    expect(problems.map((problem) => problem.split(':')[0])).toEqual(['Line 1', 'Line 2', 'Line 3', 'Line 5']);
  });
});

const details: MachineDetails = {
  kind: 'vps',
  purpose: null,
  additionalRoleCodes: [],
  tags: [],
  alwaysOn: true,
  isHomeGateway: false,
  acceptsNewServices: false,
  placementNotes: null,
  notes: null,
  providerName: null,
  productName: null,
  providerLabel: null,
  consoleUrl: null,
  priceCents: 2400,
  termMonths: 12,
  renewalDate: null,
  networkGbps: null,
  trafficUnmetered: false,
  trafficAllowanceTb: null,
  trafficResetDay: null,
  trafficCounting: 'unknown',
};

describe('listChanges', () => {
  it('lists only what differs, in words', () => {
    expect(
      listChanges(details, { ...details, purpose: 'Photo library', priceCents: 123_456, tags: ['b', 'a'] }),
    ).toEqual([
      { label: 'Purpose', before: 'empty', after: 'Photo library' },
      { label: 'Tags', before: 'empty', after: 'a, b' },
      { label: 'Price per term', before: '$24.00', after: '$1,234.56' },
    ]);
  });

  it('compares values and not their texts', () => {
    expect(listChanges(details, { ...details, purpose: 'empty' })).toHaveLength(1);
    expect(listChanges({ ...details, tags: ['a, b'] }, { ...details, tags: ['a', 'b'] })).toHaveLength(1);
  });

  it('ignores another order of the same tags', () => {
    expect(listChanges({ ...details, tags: ['a', 'b'] }, { ...details, tags: ['b', 'a'] })).toEqual([]);
  });
});

describe('machineDetailsSchema', () => {
  it.each([
    ['trafficResetDay', 32, 'Enter a day from 1 to 31'],
    ['termMonths', 1.5, 'Enter a whole number of months, from 1 to 120'],
    ['networkGbps', 0, 'Enter a number greater than 0'],
    ['networkGbps', NaN, 'Enter a number greater than 0'],
    ['purpose', 'a'.repeat(201), 'Use at most 200 characters'],
    ['priceCents', -1, 'Enter a price from $0 to $1,000,000'],
  ])('says what to enter instead of %s %s', (field, value, message) => {
    const { error } = machineDetailsSchema.safeParse({ ...details, [field]: value });
    expect(error?.issues[0]).toMatchObject({ path: [field], message });
  });

  it.each(['javascript:alert(1)', 'data:text/html,x', 'console.example.dev'])(
    'refuses the console %s',
    (consoleUrl) => {
      expect(machineDetailsSchema.safeParse({ ...details, consoleUrl }).success).toBe(false);
    },
  );

  it('refuses an allowance for unmetered traffic', () => {
    expect(machineDetailsSchema.safeParse({ ...details, trafficUnmetered: true, trafficAllowanceTb: 1 }).success).toBe(
      false,
    );
  });
});

describe('filterMachines', () => {
  const summary = (values: Partial<MachineSummary>) =>
    ({
      name: null,
      identifier: null,
      purpose: null,
      alsoSearched: [],
      status: 'unknown',
      roles: [],
      city: null,
      providerName: null,
      kind: 'vps',
      hosting: 'provider',
      tags: [],
      ...values,
    }) as MachineSummary;
  const copper = summary({ name: 'copper', identifier: 'app01.nyc', city: 'New York', tags: ['client'] });
  const marble = summary({ name: 'marble', city: 'Frankfurt', alsoSearched: ['203.0.113.7'] });
  const machines = [copper, marble, summary({})];

  it('needs every word, in any field', () => {
    expect(filterMachines(machines, { text: 'APP01 copper' })).toEqual([copper]);
    expect(filterMachines(machines, { text: 'copper marble' })).toEqual([]);
    expect(filterMachines(machines, { text: '203.0.113.7' })).toEqual([marble]);
  });

  it('takes any value of one filter, and needs every filter', () => {
    expect(filterMachines(machines, { location: ['New York', 'Frankfurt'] })).toEqual([copper, marble]);
    expect(filterMachines(machines, { location: ['New York', 'Frankfurt'], tag: ['client'] })).toEqual([copper]);
    expect(filterMachines(machines, { location: [] })).toEqual(machines);
  });

  it('offers only values that some machine has', () => {
    const location = machineFilters.find(({ key }) => key === 'location');
    expect(location && listFilterOptions(machines, location)).toEqual(['Frankfurt', 'New York']);
  });
});

describe('readGuide', () => {
  const header = 'title: A: guide\nversion: 1\ncreated: now\nmodified: now\ntested:\ntested_versions:';

  it('splits the lines about the guide from its text', () => {
    expect(readGuide(`---\n${header}\n---\n\n# Text\n`)).toMatchObject({
      title: 'A: guide',
      tested: '',
      text: '# Text',
    });
  });

  it('refuses a guide without them', () => {
    expect(() => readGuide('# Text')).toThrow();
  });
});
