import { describe, expect, it } from 'vitest';
import { describeStatus, type MachineFacts, type SourceState } from '../../src/server/machines/health';

const now = Date.parse('2026-12-31T12:00:00Z');
const minute = 60_000;
const source = (label: string, isUp: boolean | null, values: Partial<SourceState> = {}): SourceState => ({
  label,
  isUp,
  readAt: new Date(now),
  age: 'current',
  ...values,
});
const pulse = (isUp: boolean | null, values?: Partial<SourceState>) => source('Pulse', isUp, values);
const tailscale = (isUp: boolean | null, values?: Partial<SourceState>) => source('Tailscale', isUp, values);
const old = { age: 'old', readAt: new Date(now - 60 * minute) } as const;

const facts: MachineFacts = {
  lifecycle: 'active',
  alwaysOn: true,
  sources: [pulse(true), tailscale(true)],
  criticals: [],
  warnings: [],
  tasks: [],
  comparableMilliseconds: 15 * minute,
};
const critical = 'Critical finding: SSH';
const warning = 'Disk 91% full';
const bothDown = [pulse(false), tailscale(false)];
const offline = 'Offline, say Pulse and Tailscale';

describe('the health status, by the order of the rules in section 8 of the spec', () => {
  it.each<[string, Partial<MachineFacts>, string, boolean, string[], (string | null)?]>([
    // Each rule against all that come after it.
    [
      'at risk before down, and shown with it',
      { criticals: [critical], warnings: [warning], sources: bothDown },
      'at_risk',
      true,
      [critical, offline, warning],
    ],
    ['at risk alone', { criticals: [critical], warnings: [warning] }, 'at_risk', false, [critical, warning]],
    ['down before warning', { warnings: [warning], sources: bothDown }, 'down', true, [offline, warning]],
    ['warning', { warnings: [warning] }, 'warning', false, [warning]],
    [
      'warning when the services disagree',
      { sources: [pulse(true), tailscale(false)] },
      'warning',
      false,
      ['Pulse says that it is online, and Tailscale that it is offline'],
    ],
    [
      'warning before unknown, with both reasons',
      { warnings: [warning], sources: [pulse(true, old)] },
      'warning',
      false,
      [warning, 'Only outdated data from Pulse'],
      'Only outdated data from Pulse',
    ],
    ['unknown without a service', { sources: [] }, 'unknown', false, ['Not monitored yet'], 'Not monitored yet'],
    [
      'unknown when all data is old',
      { sources: [pulse(true, old), tailscale(false, old)] },
      'unknown',
      false,
      ['Only outdated data from Pulse and Tailscale'],
      'Only outdated data from Pulse and Tailscale',
    ],
    [
      'unknown when nobody reads the service',
      { sources: [tailscale(true, { age: 'off' })] },
      'unknown',
      false,
      ['Reading Tailscale is turned off'],
      'Reading Tailscale is turned off',
    ],
    [
      'unknown when the service does not say',
      { sources: [tailscale(null)] },
      'unknown',
      false,
      ['Tailscale says nothing about whether it is online'],
      'Tailscale says nothing about whether it is online',
    ],
    ['healthy', {}, 'healthy', false, ['Online, say Pulse and Tailscale']],
  ])('%s', (_, changes, status, isDown, reasons, unknownReason = null) => {
    expect(describeStatus({ ...facts, ...changes })).toEqual({ status, isDown, reasons, unknownReason });
  });

  it('goes by the services that know something now when the other one is stopped or missing', () => {
    const statusOf = (...sources: SourceState[]) => describeStatus({ ...facts, sources }).status;
    expect(statusOf(tailscale(false))).toBe('down');
    expect(statusOf(pulse(true, old), tailscale(false))).toBe('down');
    expect(statusOf(pulse(false, old), tailscale(true))).toBe('healthy');
    expect(statusOf(pulse(false, { age: 'off' }), tailscale(true))).toBe('healthy');
  });

  it('believes the newer reading when the owner made the other schedule slow', () => {
    const hoursAgo = { readAt: new Date(now - 300 * minute) };
    const describeSources = (...sources: SourceState[]) => describeStatus({ ...facts, sources });
    expect(describeSources(pulse(false), tailscale(true, hoursAgo))).toMatchObject({
      status: 'down',
      reasons: ['Offline, says Pulse'],
    });
    expect(describeSources(pulse(true), tailscale(false, hoursAgo)).status).toBe('healthy');
    // As far apart as the first schedules allow.
    expect(describeSources(pulse(true), tailscale(false, { readAt: new Date(now - 6 * minute) })).status).toBe(
      'warning',
    );
  });
});

describe('a machine that may be switched off', () => {
  it('is grey and says nothing else while it is off, whatever was found before', () => {
    const off = { ...facts, alwaysOn: false, sources: bothDown, criticals: [critical], warnings: [warning] };
    expect(describeStatus(off)).toEqual({
      status: 'offline',
      isDown: false,
      reasons: ['Switched off or unreachable. It is not always on'],
      unknownReason: null,
    });
  });

  it('gets no warning while only one service has noticed, and is like any other while it is on', () => {
    const machine = { ...facts, alwaysOn: false };
    expect(describeStatus({ ...machine, sources: [pulse(false), tailscale(true)] }).status).toBe('healthy');
    expect(describeStatus({ ...machine, criticals: [critical] }).status).toBe('at_risk');
    expect(describeStatus({ ...machine, sources: [tailscale(false, old)] }).status).toBe('unknown');
  });
});

it('shows the lifecycle of a machine that is not active, whatever the services say', () => {
  for (const lifecycle of ['unassigned', 'retired', 'draft'] as const) {
    expect(describeStatus({ ...facts, lifecycle, criticals: [critical], sources: bothDown })).toMatchObject({
      status: lifecycle,
      isDown: false,
    });
  }
});
