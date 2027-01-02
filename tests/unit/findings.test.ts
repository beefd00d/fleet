import { expect, it } from 'vitest';
import { explainFindings } from '../../src/components/domains/findings';
import type { NameFinding, OtherRecord, PointedName, RecordFinding, ShownRecord } from '../../src/shared';

const nameWith = (name: string, records: (RecordFinding | null)[], findings: NameFinding[] = []) =>
  ({
    name,
    findings,
    records: records.map((finding, index) => ({ id: `${name} ${index}`, finding, outside: null }) as ShownRecord),
  }) as PointedName;

const explain = (names: PointedName[], others: OtherRecord[] = []) => explainFindings({ names, others });

it('explains each kind once, with how many there are', () => {
  expect(explain([nameWith('photos.example.com', [null])])).toEqual([]);
  expect(explain([nameWith('photos.example.com', ['unknown_public_address', null])])).toEqual([
    '1 record points at an address that no machine in Fleet has. Such an address may now belong to someone else, who could run a site under your name.',
  ]);
  const several = [
    nameWith('photos.example.com', ['unknown_public_address', 'unknown_public_address'], ['only_ipv6']),
    nameWith('music.example.com', ['unknown_public_address', 'missing_address']),
  ];
  expect(explain(several)).toEqual([
    '1 name has only an IPv6 address, which some visitors cannot reach.',
    '3 records point at addresses that no machine in Fleet has. Such an address may now belong to someone else, who could run a site under your name.',
    expect.stringMatching(/^1 record points at an address that Fleet has not recently seen/),
  ]);
});

it('says nothing of a risk for a private address, and counts a name with two entries once', () => {
  expect(explain([nameWith('attic.example.com', ['unknown_private_address'])])).toEqual([]);
  const twice = [1, 2].map(() => nameWith('photos.example.com', [null], ['several_entries']));
  expect(explain(twice)).toEqual([expect.stringMatching(/^1 name has more than one entry\./)]);
});

it('counts another record that was made one with an address outside Fleet', () => {
  const other = { id: 'other', finding: 'unknown_public_address', outside: null } as OtherRecord;
  expect(explain([], [other])).toEqual([expect.stringMatching(/^1 record points/)]);
});

it('says on which tab something was changed outside', () => {
  const outside = { id: 'other', finding: null, outside: { state: 'deleted' } } as OtherRecord;
  expect(explain([nameWith('photos.example.com', [null])], [outside])).toEqual([
    '1 record was changed or deleted outside Fleet. Choose what to keep under Other records.',
  ]);
});
