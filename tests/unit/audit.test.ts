import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { auditChecks, parseAudit, readAuditCheck, type Audit, type AuditCheckName } from '../../src/shared';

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
  it.each(['machine-after-setup', 'later-checks', 'docker-and-proxmox'])('understands everything in %s', (name) => {
    const audit = readRecorded(name);
    const names = namesIn(audit);
    expect(names.length).toBeGreaterThan(15);
    expect(names.filter((check) => !(checkNames as string[]).includes(check))).toEqual([]);
    for (const check of names) {
      expect([check, readAuditCheck(audit, check as AuditCheckName).status]).toEqual([
        check,
        expect.stringMatching(/^(known|absent)$/),
      ]);
    }
  });

  it('has an example of every check', () => {
    const recorded = [...namesIn(readRecorded('machine-after-setup')), ...namesIn(readRecorded('later-checks'))];
    expect(checkNames.filter((check) => !recorded.includes(check))).toEqual([]);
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
