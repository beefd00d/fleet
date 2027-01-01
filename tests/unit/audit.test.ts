import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  auditChecks,
  journalCursor,
  journalCursorPattern,
  parseAudit,
  readAuditCheck,
  type Audit,
  type AuditCheckName,
} from '../../src/shared';

const checkNames = Object.keys(auditChecks) as AuditCheckName[];

function readRecorded(name: string): Audit {
  const audit = parseAudit(JSON.parse(readFileSync(`tests/recorded/fleetAudit/${name}.json`, 'utf8')));
  if (!audit) throw new Error('This is no audit');
  return audit;
}
const namesIn = ({ sections }: Audit) =>
  Object.entries(sections).flatMap(([section, checks]) => Object.keys(checks).map((check) => `${section}.${check}`));

describe('readAuditCheck', () => {
  // The second was written by hand and has the checks that came with 1.7.0. The third has them from a machine with Docker and a Proxmox node.
  // The last two have the sections of the hardware: recorded, and made up.
  it.each([
    'machine-after-setup',
    'later-checks',
    'docker-and-proxmox',
    'hardware-damaged',
    'made-up-failing-hardware',
  ])('understands everything in %s', (name) => {
    const audit = readRecorded(name);
    const names = namesIn(audit);
    expect(names.length).toBeGreaterThan(5);
    expect(names.filter((check) => !(checkNames as string[]).includes(check))).toEqual([]);
    for (const check of names) {
      expect([check, readAuditCheck(audit, check as AuditCheckName).status]).toEqual([
        check,
        expect.stringMatching(/^(known|absent)$/),
      ]);
    }
  });

  it('has an example of every check', () => {
    const recorded = ['machine-after-setup', 'later-checks', 'made-up-failing-hardware'].flatMap((name) =>
      namesIn(readRecorded(name)),
    );
    // Fleet makes the messages from `kernel.log`.
    expect(checkNames.filter((check) => check !== 'kernel.messages' && !recorded.includes(check))).toEqual([]);
  });

  it('takes the same positions in the journal as fleet-audit', () => {
    const program = readFileSync('bootstrap/roles/audit/files/fleet-audit', 'utf8');
    expect(program).toContain(`JOURNAL_CURSOR = re.compile(r"${journalCursorPattern}")`);
    const real =
      's=03160c38edaf4fa6a0c83cfc0ebdcc7f;i=2860;b=94961fc0b8ec4de2872a0ae914fc3305;m=57d5f1a;t=663fc3b165de8;x=f8d470d2a69d6f17';
    expect(journalCursor.safeParse(real).success).toBe(true);
    for (const cursor of ['a=1', 't=1', `s=1;t=${'f'.repeat(200)}`, 's=1;t=1;t=2', 's=1;t=1\n', "s=1;t=1'"]) {
      expect(journalCursor.safeParse(cursor).success).toBe(false);
    }
  });

  it('never takes a gap for an answer', () => {
    const audit = parseAudit({
      schema_version: 1,
      sections: {
        system: { hostname: { status: 'known', value: { running: 7 } }, kernel: 'broken' },
        tailscale: {
          ssh: { status: 'unknown', reason: 'timed out', detail: 'tailscale took over 10 seconds' },
          service: { status: 'unknown', reason: 'not installed' },
        },
        network: { addresses: { status: 'partial', value: [], problems: ['eth0: unreadable'] } },
      },
    });
    if (!audit) throw new Error('This is no audit');
    expect(readAuditCheck(audit, 'system.hostname')).toEqual({ status: 'unknown', reason: 'unexpected answer' });
    expect(readAuditCheck(audit, 'system.kernel')).toMatchObject({ status: 'unknown' });
    expect(readAuditCheck(audit, 'tailscale.ssh')).toEqual({
      status: 'unknown',
      reason: 'timed out: tailscale took over 10 seconds',
    });
    expect(readAuditCheck(audit, 'tailscale.service')).toEqual({ status: 'absent' });
    expect(readAuditCheck(audit, 'network.addresses')).toMatchObject({
      status: 'partial',
      problems: ['eth0: unreadable'],
    });
    expect(readAuditCheck(audit, 'updates.waiting')).toEqual({ status: 'missing' });
    expect(parseAudit({ schema_version: 2, sections: {} })).toBeNull();
  });
});
