import { describe, expect, it } from 'vitest';
import { describeAddress, networkOf, privateIpv4NetworkOf } from '../../src/server/machines/addressScope';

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

describe('privateIpv4NetworkOf', () => {
  it.each([
    ['192.168.1.77', 24, '192.168.1.0/24'],
    ['10.20.13.200', 20, '10.20.0.0/20'],
    ['172.16.5.130', 25, '172.16.5.128/25'],
    ['10.1.2.3', 8, '10.0.0.0/8'],
    // Wider than the private range, up to the whole internet.
    ['10.1.2.3', 7, null],
    ['192.168.1.77', 0, null],
    ['192.168.1.77', 15, null],
    ['192.168.1.77', 31, null],
    ['192.168.1.77', 32, null],
    ['203.0.113.5', 24, null],
    ['100.64.0.5', 24, null],
    ['169.254.1.1', 16, null],
  ])('gives %s with the prefix %i the network %s', (address, prefix, network) => {
    expect(privateIpv4NetworkOf(address, prefix)).toBe(network);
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
