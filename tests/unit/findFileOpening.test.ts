import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { compareWaysIn } from '../../src/server/firewall/compareWaysIn';
import { findFileOpening } from '../../src/server/firewall/findFileOpening';
import { readLoadedWays } from '../../src/server/firewall/loadedRules';
import { addressFamilies } from '../../src/shared';
import { readUfwLine } from '../ufwLine';

const cases = z
  .array(
    z.object({
      name: z.string(),
      loaded: z.array(z.string()),
      before: z.array(z.string()),
      after: z.array(z.string()),
      openings: z.array(
        z.object({
          family: z.enum(addressFamilies),
          rule: z.string(),
          source: z.string().nullable(),
          ports: z.array(z.number()),
          widens: z.boolean().optional(),
        }),
      ),
      problems: z.array(z.string()).default([]),
      refused: z.enum(['line', 'internet', 'tailnet']).nullable(),
      is_locked: z.boolean().default(true),
      home_network: z.string().nullable().default(null),
    }),
  )
  .parse(JSON.parse(readFileSync('bootstrap/roles/firewall_rules/tests/loading.json', 'utf8')));

const kinds = { opened: 'internet', closed_to_tailnet: 'tailnet', closed_to_home: 'home' } as const;

describe('what UFW loads from its files with a change', () => {
  // The program on the machine has the same table. What the machine cannot read there is an answer of its own, and no opening.
  it.each(cases.filter(({ problems }) => problems.length === 0))('$name', ({ openings, refused, ...lines }) => {
    const machine = {
      isLocked: lines.is_locked,
      homeNetwork: lines.home_network,
      sshPorts: [22, 5822],
      letsInByDefault: false,
    };
    const loaded = addressFamilies.flatMap((family) => {
      const own = lines.loaded.filter((line) => line.startsWith(`${family} `));
      return readLoadedWays(
        family,
        own.map((line) => line.slice(family.length + 1)),
      ).atLeast;
    });
    const [before, after] = [lines.before, lines.after].map((rules) => rules.map(readUfwLine)) as [
      ReturnType<typeof readUfwLine>[],
      ReturnType<typeof readUfwLine>[],
    ];
    const byRules = compareWaysIn(loaded, after, machine);
    const takenAway = before.filter((_, index) => !lines.after.includes(lines.before[index] ?? ''));
    const byLine = findFileOpening(openings, { loaded, before, after, takenAway }, machine);
    expect(byRules ? kinds[byRules.kind] : byLine && 'line').toBe(refused);
  });
});
