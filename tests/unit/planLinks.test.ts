import { describe, expect, it } from 'vitest';
import { planLinks, type KnownMachine, type Link } from '../../src/server/matching/planLinks';
import type { ExternalItem } from '../../src/shared';

const item = (
  externalId: string,
  name: string,
  address?: string,
  values: Partial<ExternalItem> = {},
): ExternalItem => ({
  externalId,
  name,
  addresses: address ? [address] : [],
  details: {},
  ...values,
});
const atlas: KnownMachine = { id: 'atlas-id', name: 'atlas', tailnetAddresses: ['100.64.0.11'] };
const copper: KnownMachine = { id: 'copper-id', name: 'copper', tailnetAddresses: [] };
const link = (externalId: string, machineId: string, matchMethod: Link['matchMethod'] = 'auto'): Link => ({
  externalId,
  machineId,
  matchMethod,
});

const plan = (items: ExternalItem[], known: Partial<Parameters<typeof planLinks>[0]> = {}) =>
  Object.fromEntries(
    planLinks({ machines: [atlas, copper], links: [], ignored: new Set(), ...known, items }).map(
      ({ externalId, machineId }) => [externalId, machineId],
    ),
  );

describe('which machine an item is', () => {
  it('goes by the name in any capitals, and by the address when the name is another one', () => {
    expect(plan([item('one', 'CoPPer'), item('two', 'other', '100.64.0.11')])).toEqual({
      one: 'copper-id',
      two: 'atlas-id',
    });
  });

  it('reads IPv6 in every spelling', () => {
    const machines = [{ ...copper, tailnetAddresses: ['fd7a:115c:a1e0::9'] }];
    expect(plan([item('one', 'other', 'fd7a:115c:a1e0:0:0:0:0:9')], { machines })).toEqual({ one: 'copper-id' });
  });

  it('is unknown when only a part of the name fits, or two have it in different capitals', () => {
    expect(plan([item('one', 'copper-1'), item('two', 'copper2')])).toEqual({});
    expect(plan([item('one', 'Copper'), item('two', 'copper')])).toEqual({});
  });

  it('is unknown when its addresses belong to two machines', () => {
    const machines = [atlas, { ...copper, tailnetAddresses: ['100.64.0.12'] }];
    expect(plan([item('one', 'x', undefined, { addresses: ['100.64.0.11', '100.64.0.12'] })], { machines })).toEqual(
      {},
    );
  });

  it('never goes by a name that somebody else gave, but by the address', () => {
    expect(plan([item('one', 'copper', undefined, { hasForeignName: true })])).toEqual({});
    expect(plan([item('one', 'x', '100.64.0.11', { hasForeignName: true })])).toEqual({ one: 'atlas-id' });
  });

  it('does not take back what is ignored because of its name, but because of its address', () => {
    const ignored = new Set(['one', 'two']);
    expect(plan([item('one', 'copper'), item('two', 'x', '100.64.0.11')], { ignored })).toEqual({ two: 'atlas-id' });
  });
});

describe('a machine that was installed again', () => {
  const before = item('old', 'atlas', '100.64.0.11');
  const after = item('new', 'atlas-1', '100.64.0.21');
  const links = [link('old', 'atlas-id')];

  it('stays the old device until Fleet knows an address of the new one, which waits for the owner', () => {
    expect(plan([before, after], { links })).toEqual({ old: 'atlas-id' });
  });

  it('is the new device once Fleet has set it up, although the old one still has the name', () => {
    const machines = [{ ...atlas, tailnetAddresses: ['100.64.0.21'] }];
    expect(plan([before, after], { links, machines })).toEqual({ new: 'atlas-id' });
    expect(plan([after, before], { machines })).toEqual({ new: 'atlas-id' });
  });

  it('is the new device by its name once the old one is removed at Tailscale', () => {
    expect(plan([item('new', 'atlas', '100.64.0.21')], { links })).toEqual({ new: 'atlas-id' });
    // Nothing took its place.
    expect(plan([after], { links })).toEqual({ old: 'atlas-id' });
  });
});

describe('links from before', () => {
  it('that the owner made win over name and address, also while the item is gone', () => {
    const links = [link('phone', 'atlas-id', 'manual')];
    expect(plan([item('one', 'atlas', '100.64.0.11'), item('phone', 'phone')], { links })).toEqual({
      phone: 'atlas-id',
    });
    expect(plan([item('one', 'atlas', '100.64.0.11')], { links })).toEqual({ phone: 'atlas-id' });
  });

  it('stay when the machine or the device gets another name', () => {
    expect(plan([item('one', 'renamed')], { links: [link('one', 'copper-id')] })).toEqual({ one: 'copper-id' });
  });

  it('go to the machine that has the address now', () => {
    const machines = [
      { ...atlas, tailnetAddresses: [] },
      { ...copper, tailnetAddresses: ['100.64.0.11'] },
    ];
    expect(plan([item('one', 'x', '100.64.0.11')], { machines, links: [link('one', 'atlas-id')] })).toEqual({
      one: 'copper-id',
    });
  });
});
