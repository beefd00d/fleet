import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { listFleetRules } from '../../src/server/firewall/fleetRules';
import { publicWebRoles } from '../../src/shared';

const homeNetwork = '192.168.1.0/24';
const file = readFileSync('bootstrap/roles/firewall/vars/main.yml', 'utf8')
  .replaceAll('{{ fleet_ssh_port }}', '5822')
  .replaceAll('{{ fleet_home_network }}', homeNetwork);

/** What `ufw show added` prints for the rules of one list in the role, which is how the role itself recognizes them. */
function readList(name: string): string[] {
  const [, rest = ''] = file.split(`\n${name}:\n`);
  return [...(rest.split('\n\n')[0] ?? '').matchAll(/shown: "([^"]+)"/g)].map(([, shown = '']) => shown);
}
const describe = ({ interface_in, from_address, to_port, protocol }: ReturnType<typeof listFleetRules>[number]) =>
  interface_in
    ? `in on ${interface_in}`
    : from_address === homeNetwork
      ? `from ${from_address} to any port ${to_port} proto ${protocol}`
      : `${to_port}/${protocol}`;

const everywhere = { hosting: 'provider', homeNetwork: null } as const;
const home = { hosting: 'home', homeNetwork } as const;
it.each([
  ['a locked web server', { ...everywhere, isLocked: true, roleCodes: ['app'] }, ['tailnet', 'web']],
  ['an open web server', { ...everywhere, isLocked: false, roleCodes: ['prx'] }, ['tailnet', 'public_ssh', 'web']],
  ['a locked database', { ...everywhere, isLocked: true, roleCodes: ['db'] }, ['tailnet']],
  ['a web server at home', { ...home, isLocked: true, roleCodes: ['app'] }, ['tailnet', 'home_ssh']],
  ['one at home without a known network', { ...home, homeNetwork: null, isLocked: true, roleCodes: [] }, ['tailnet']],
])('knows the rules that the role firewall wants on %s', (_name, machine, lists) => {
  const expected = lists.flatMap((name) => readList(`firewall_rules_${name}`));
  expect(expected.length).toBeGreaterThanOrEqual(lists.length);
  const rules = listFleetRules(machine);
  expect(rules.filter(({ family }) => family === 'ipv4').map(describe)).toEqual(expected);
  const forIpv6 = expected.filter((shown) => !shown.startsWith('from '));
  expect(rules.filter(({ family }) => family === 'ipv6').map(describe)).toEqual(forIpv6);
});

it('opens the web for the same roles as the role firewall', () => {
  const [, codes = ''] = /intersect\(\[([^\]]+)\]\)/.exec(file) ?? [];
  expect(codes.replaceAll("'", '').split(', ').sort()).toEqual([...publicWebRoles].sort());
});
