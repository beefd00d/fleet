import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { compareWaysIn } from '../../src/server/firewall/compareWaysIn';
import type { UfwRule } from '../../src/shared';

const cases = z
  .array(
    z.object({
      name: z.string(),
      before: z.array(z.string()),
      after: z.array(z.string()),
      refused: z.enum(['internet', 'tailnet', 'home']).nullable(),
      is_locked: z.boolean().default(true),
      home_network: z.string().nullable().default(null),
      lets_in_by_default: z.boolean().default(false),
    }),
  )
  .parse(JSON.parse(readFileSync('bootstrap/roles/firewall_rules/tests/results.json', 'utf8')));

const kinds = { internet: 'opened', tailnet: 'closed_to_tailnet', home: 'closed_to_home' } as const;

/** The family, then what UFW writes after "### tuple ###". */
function readRule(line: string): UfwRule {
  const fields = line.split(' ');
  const [family, action = '', protocol = '', toPort = '', toAddress = '', fromPort = '', fromAddress = ''] = fields;
  const route = fields.at(-1) ?? '';
  return {
    family: family === 'ipv6' ? 'ipv6' : 'ipv4',
    action: action.replace('route:', ''),
    direction: action.startsWith('route:') ? 'routed' : 'in',
    protocol,
    to_address: toAddress,
    to_port: toPort,
    to_application: fields.length > 8 ? (fields[7] ?? null) : null,
    from_address: fromAddress,
    from_port: fromPort,
    from_application: null,
    interface_in: route.startsWith('in_') ? route.slice('in_'.length) : null,
    interface_out: null,
    log: null,
    comment: '',
  };
}

describe('what a change of the rules does to SSH', () => {
  // The program on the machine has the same table.
  it.each(cases)('$name', ({ before, after, refused, ...machine }) => {
    const found = compareWaysIn(before.map(readRule), after.map(readRule), {
      isLocked: machine.is_locked,
      homeNetwork: machine.home_network,
      sshPorts: [22, 5822],
      letsInByDefault: machine.lets_in_by_default,
    });
    expect(found?.kind ?? null).toBe(refused && kinds[refused]);
  });
});
