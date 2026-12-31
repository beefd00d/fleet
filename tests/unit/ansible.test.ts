import { expect, it } from 'vitest';
import type { Access } from '../../src/server/ssh/access';
import { describeInventory, PlaybookReport } from '../../src/worker/ansible';

const access = {
  machineId: 'machine-1',
  host: '192.0.2.10',
  port: 22,
  username: 'root',
  route: { kind: 'direct' },
} as Access;
const files = {
  keyFiles: { ed25519: '/tmp/job/ed25519', rsa4096: '/tmp/job/rsa4096' },
  knownHostsFile: '/tmp/job/known-hosts',
  controlDirectory: '/tmp/job/connections',
};

it('marks every text of the inventory as no template', () => {
  const inventory = describeInventory({
    access,
    files,
    variables: {
      fleet_name: 'atlas',
      fleet_automatic_updates_time: '',
      fleet_firewall_owner_rules: [{ port: '8443' }],
      fleet_admin_ssh_keys: ['ssh-ed25519 AAAA {{ lookup("env", "HOME") }}'],
    },
    tags: ['base'],
    sudoPassword: 'it\'s "{{ 1 }}"',
  });
  expect(inventory).toContain('"atlas": {');
  expect(inventory).toContain(`!unsafe ${JSON.stringify('ssh-ed25519 AAAA {{ lookup("env", "HOME") }}')}`);
  expect(inventory).toContain(`"ansible_become_password": !unsafe ${JSON.stringify('it\'s "{{ 1 }}"')}`);
  // Ansible reads `!unsafe ""` as null, and a marked port as a number, which the roles refuse.
  expect(inventory).toContain('"port": "8443"');
  expect(inventory).toContain('"fleet_automatic_updates_time": ""');
  expect(inventory).toContain('"ansible_port": 22');
  expect(inventory).toContain('StrictHostKeyChecking=yes');
});

const play = (...events: unknown[]) => {
  const lines: string[] = [];
  const report = new PlaybookReport((text) => lines.push(text));
  events.forEach((event) => report.read(typeof event === 'string' ? event : JSON.stringify(event)));
  return { report, lines };
};
const result = (event: string, name: string, host: object) => ({
  _event: event,
  task: { name },
  hosts: { atlas: host },
});

it('turns the events of Ansible into lines', () => {
  const { report, lines } = play(
    'plain text',
    { _event: 'v2_playbook_on_start' },
    result('v2_runner_on_ok', 'base : Set the hostname', { changed: true, action: 'command' }),
    result('v2_runner_on_ok', 'base : Tell the owner', { changed: false, action: 'debug', msg: 'Restart it soon' }),
    result('v2_runner_on_skipped', 'base : Not here', { skipped: true }),
    { _event: 'v2_playbook_on_stats', stats: { atlas: { ok: 2, changed: 0 } } },
  );
  expect(lines).toEqual([
    'plain text',
    'changed  base : Set the hostname',
    'ok       base : Tell the owner',
    '         Restart it soon',
  ]);
  expect(report).toMatchObject({ summary: '2 tasks, nothing changed', failure: null, isUnreachable: false });
});

it('gives the reason of the last failure, also of one item in a loop', () => {
  const { report } = play(
    result('v2_runner_on_failed', 'base : Try', { msg: 'ignored' }),
    result('v2_runner_on_failed', 'base : Install', {
      msg: 'All items completed',
      results: [{ changed: true }, { failed: true, msg: 'No package', stderr: 'E: not found' }],
    }),
  );
  expect(report.failure).toBe('base : Install: No package. E: not found');
  expect(play(result('v2_runner_on_unreachable', 'Ask', { msg: 'timed out' })).report.isUnreachable).toBe(true);
});
