import { describe, expect, it } from 'vitest';
import { describeAddress, networkOf } from '../../src/server/machines/addressScope';

describe('describeAddress', () => {
  it.each([
    ['203.0.113.200', 'public'],
    ['2001:db8::20', 'public'],
    ['10.0.0.5', 'private'],
    ['172.31.255.255', 'private'],
    ['172.32.0.1', 'public'],
    ['fd00::1', 'private'],
    ['100.64.0.10', 'tailnet'],
    ['fd7a:115c:a1e0::1', 'tailnet'],
    ['100.128.0.1', 'public'],
    ['0.0.0.0', null],
    ['127.0.0.1', null],
    ['169.254.1.1', null],
    ['224.0.0.1', null],
    ['255.255.255.255', null],
    ['::', null],
    ['::1', null],
    ['::ffff:203.0.113.1', null],
    ['fe80::1', null],
    ['ff02::1', null],
  ])('gives %s the scope %s', (address, scope) => {
    expect(describeAddress(address).scope).toBe(scope);
  });

  it('writes an IPv6 address in one way only', () => {
    expect(describeAddress('2001:0DB8:0:0::0020')).toEqual({
      address: '2001:db8::20',
      family: 'ipv6',
      scope: 'public',
    });
  });
});

describe('networkOf', () => {
  it.each([
    ['2001:db8:1:2:3:4:5:6', 64, '2001:db8:1:2::/64'],
    ['2001:db8::10', 64, '2001:db8::/64'],
    ['2001:db8:1:2:ffff::1', 68, '2001:db8:1:2:f000::/68'],
    ['2001:db8::ffff', 124, '2001:db8::fff0/124'],
    ['2001:db8::1', 128, null],
  ])('gives %s with the prefix %i the range %s', (address, prefix, range) => {
    expect(networkOf(address, prefix)).toBe(range);
  });
});
