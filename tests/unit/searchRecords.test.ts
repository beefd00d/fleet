import { expect, it } from 'vitest';
import { joinDomains, parseDomains } from '../../src/components/domains/domainSearch';
import { searchHistory, searchNames, searchOthers } from '../../src/components/domains/searchRecords';
import type { DnsSave, OtherRecord, PointedName } from '../../src/shared';

const nameWith = (name: string, content: string, machineName: string) =>
  ({ name, runsOn: null, records: [{ content, owners: [{ machineName }], outside: null }] }) as unknown as PointedName;

it('finds names by name, address and machine, with all of the words', () => {
  const names = [
    nameWith('photos.example.com', '192.0.2.20', 'copper'),
    nameWith('music.example.com', '192.0.2.30', 'silver'),
  ];
  const find = (search: string) => searchNames(names, search).map(({ name }) => name);
  expect(find(' ')).toHaveLength(2);
  expect(find('PHOTOS')).toEqual(['photos.example.com']);
  expect(find('2.30')).toEqual(['music.example.com']);
  expect(find('example silver')).toEqual(['music.example.com']);
  expect(find('photos silver')).toEqual([]);
});

it('finds a record also by the value that it was changed to outside', () => {
  const record = { name: 'example.com', content: 'mail.example.net', outside: { state: 'changed', content: 'mx2' } };
  const others = [record as unknown as OtherRecord];
  expect(searchOthers(others, 'mx2')).toHaveLength(1);
  expect(searchOthers(others, 'mail')).toHaveLength(1);
  expect(searchOthers(others, 'spf')).toEqual([]);
});

it('finds a change by what was there before', () => {
  const change = { type: 'A', name: 'photos.example.com', before: '192.0.2.20', after: null };
  const history = [{ reason: 'Delete photos.example.com', actor: 'owner@example.dev', changes: [change] }];
  expect(searchHistory(history as unknown as DnsSave[], '192.0.2.20')).toHaveLength(1);
  expect(searchHistory(history as unknown as DnsSave[], '192.0.2.30')).toEqual([]);
});

it('reads the chosen domains from the address of the page and back', () => {
  expect(parseDomains(undefined)).toEqual([]);
  expect(parseDomains('Example.com, example.dev,,example.com')).toEqual(['example.com', 'example.dev']);
  expect(joinDomains(['example.com', 'example.dev'])).toBe('example.com,example.dev');
  expect(joinDomains([])).toBeUndefined();
});
