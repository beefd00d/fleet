import { describe, expect, it } from 'vitest';
import { describeEvent, describeFindings, describeFound, titleOfFinding } from '../../src/server/checks/findingText';
import type { PublicSshHistory } from '../../src/server/ssh/publicSshHistory';
import { checkDefinitions, checkKeys, type CheckDifference, type CheckKey } from '../../src/shared';

const finding = (actual: string | null, values: Partial<CheckDifference> = {}): CheckDifference => ({
  id: actual ?? 'gone',
  severity: 'critical',
  expected: null,
  actual,
  firstSeenAt: '2026-12-30T12:00:00.000Z',
  meaning: '',
  ...values,
});
const port = (number: number, family: string, target = 'Open to the internet') =>
  finding(`Port ${number} over ${family}: ${target}`, { id: `port:tcp/${number}|${family.toLowerCase()}` });
const textsOf = (key: CheckKey, found: CheckDifference[], history: PublicSshHistory = 'closed_before') =>
  describeFindings(key, found, history).map(({ text }) => text);

it.each(checkKeys)('%s has one title for what is right and another for what is wrong', (key) => {
  const { title, problemTitle } = checkDefinitions[key];
  expect(problemTitle).not.toBe('');
  expect(problemTitle).not.toBe(title);
});

const withLists = checkKeys.filter((key) => checkDefinitions[key].appliesFrom === 'reviewed');
it.each(withLists)('%s calls nothing new that the owner unticked in a review, until it changes', (key) => {
  const { problemTitle } = checkDefinitions[key];
  const rejected = finding('something', { isRejected: true });
  const changed = { ...rejected, hasChangedSinceReview: true };
  const [text] = textsOf(key, [rejected]);
  expect(text).toMatch(/you said is not expected.*: something$/);
  expect(text).not.toMatch(/\b(new|changed|unexpected)\b/i);
  expect(textsOf(key, [changed, rejected])).toEqual([`${problemTitle}: something`, text]);
  expect(titleOfFinding(key, 'closed_before', [changed, rejected])).toBe(problemTitle);
  expect(titleOfFinding(key, 'closed_before', [])).toBe(problemTitle);
});

describe('the text about public SSH', () => {
  it('has all ports in one sentence', () => {
    const found = [port(5822, 'IPv4'), port(22, 'IPv4')];
    expect(textsOf('ssh_public_ports', found)).toEqual(['Public SSH is open: ports 22 and 5822 over IPv4']);
    expect(textsOf('ssh_public_ports', found, 'unknown')).toEqual(['Public SSH is open: ports 22 and 5822 over IPv4']);
    expect(textsOf('ssh_public_ports', found, 'never_closed')).toEqual([
      'Public SSH was never closed: ports 22 and 5822 are open to the internet over IPv4',
    ]);
    expect(describeFindings('ssh_public_ports', found, 'unknown')[0]?.differences).toEqual(found);
  });

  it('calls only the ports of the setup never closed, and only where they are open to everybody', () => {
    const git = port(2222, 'IPv4');
    expect(textsOf('ssh_public_ports', [git, port(22, 'IPv4')], 'never_closed')).toEqual([
      'Public SSH was never closed: port 22 is open to the internet over IPv4',
      'Public SSH is open: port 2222 over IPv4',
    ]);
    expect(textsOf('ssh_public_ports', [git, port(22, 'IPv4', 'Open to 203.0.113.9')], 'never_closed')).toEqual([
      'Public SSH is open: port 2222 over IPv4; port 22 over IPv4, for 203.0.113.9',
    ]);
  });

  it('keeps address families apart only where their ports differ', () => {
    const both = [port(22, 'IPv4'), port(22, 'IPv6')];
    expect(textsOf('ssh_public_ports', both)).toEqual(['Public SSH is open: port 22 over IPv4 and IPv6']);
    expect(textsOf('ssh_public_ports', [...both, port(5822, 'IPv6')])).toEqual([
      'Public SSH is open: port 22 over IPv4; ports 22 and 5822 over IPv6',
    ]);
  });

  it('leaves out a smaller opening of a port that is open to the internet, and names the lists of Proxmox', () => {
    const list = 'Port 22 over IPv4: Open to ipset PVEFW-0-management-v4';
    const both = finding(`${list}; Port 22 over IPv4: Open to the internet`);
    expect(textsOf('ssh_public_ports', [both])).toEqual(['Public SSH is open: port 22 over IPv4']);
    expect(describeFound('ssh_public_ports', both)).toBe('Port 22 over IPv4: Open to the internet');
    expect(textsOf('ssh_public_ports', [finding(list)])).toEqual([
      "Public SSH is open: port 22 over IPv4, for the management addresses of Proxmox's firewall",
    ]);
    expect(describeFound('ssh_public_ports', finding(list))).toBe(
      "Port 22 over IPv4: Open to the management addresses of Proxmox's firewall",
    );
    const other = port(22, 'IPv6', 'Open to 2001:db8::/32');
    expect(textsOf('ssh_public_ports', [both, other])).toEqual([
      'Public SSH is open: port 22 over IPv4; port 22 over IPv6, for 2001:db8::/32',
    ]);
  });

  it('says that IPv6 was not tested', () => {
    expect(textsOf('ssh_public_ports', [{ ...port(22, 'IPv4'), isIpv6Untested: true }])).toEqual([
      'Public SSH is open: port 22 over IPv4. IPv6 was not tested from outside, see Settings > Checks',
    ]);
  });

  it('hides nothing of a value that it cannot read', () => {
    const found = [port(22, 'IPv4'), finding('More than fit here')];
    expect(textsOf('ssh_public_ports', found)).toEqual([
      'Public SSH is open: Port 22 over IPv4: Open to the internet',
      'Public SSH is open: More than fit here',
    ]);
  });
});

it('says of other checks what is wrong, and what was found', () => {
  expect(textsOf('ssh_listening', [finding('SSH listens on port 22')])).toEqual(['SSH also listens on port 22']);
  expect(textsOf('ssh_setup_key', [finding("Fleet's key still lets root in")])).toEqual([
    "Fleet's setup key is still there: Fleet's key still lets root in",
  ]);
  expect(textsOf('accounts_logins', [finding('sam'), finding('eve')])).toEqual([
    'A new user can log in: sam',
    'A new user can log in: eve',
  ]);
  expect(textsOf('firewall_rules', [finding(null, { expected: 'allow 443' })])).toEqual([
    'The firewall rules changed: no longer there: allow 443',
  ]);
});

it('names in an event about the end what was open', () => {
  const found = [port(22, 'IPv4')];
  expect(describeEvent('Not as expected', 'ssh_public_ports', found, 'closed_before')).toBe(
    'Not as expected: Public SSH is open: port 22 over IPv4',
  );
  expect(describeEvent('As expected again', 'ssh_public_ports', found, 'closed_before')).toBe(
    'As expected again. Found before: Public SSH is open: port 22 over IPv4',
  );
});
