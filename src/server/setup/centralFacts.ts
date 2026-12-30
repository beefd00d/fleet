import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { addressFamilies, addressFamilySchema } from '../../shared';
import { describeError, writeLog } from '../log';

const auditFile = 'latest.json';
const knownSchemaVersion = 1;
// fleet-audit runs every hour. After two missed runs its answer may no longer be true.
const oldestAuditMilliseconds = 3 * 60 * 60 * 1000;

// The order in which the owner reads them: how the world reaches the machine first.
const shownScopes = ['public', 'tailnet', 'private'] as const;

/** The part of fleet-audit's output that Fleet reads. `docs/bootstrap.md` describes all of it. */
const auditSchema = z.object({
  schema_version: z.literal(knownSchemaVersion),
  generated_at: z.iso.datetime(),
  sections: z.object({
    network: z.object({
      addresses: z.object({
        // Missing when the audit could not find out.
        value: z
          .array(
            z.object({
              address: z.union([z.ipv4(), z.ipv6()]),
              family: addressFamilySchema,
              interface: z.string(),
              prefix_length: z.number().int(),
              scope: z.enum(['public', 'tailnet', 'private', 'reserved', 'any', 'docker']),
            }),
          )
          .default([]),
      }),
    }),
  }),
});

/** The addresses that fleet-audit found on this machine, public ones first and IPv4 before IPv6, or none when it has not run lately. */
export function readCentralAddresses(directory: string | undefined, now = Date.now()) {
  if (!directory) return [];
  try {
    const { generated_at: generatedAt, sections } = auditSchema.parse(
      JSON.parse(readFileSync(join(directory, auditFile), 'utf8')),
    );
    if (now - Date.parse(generatedAt) > oldestAuditMilliseconds) {
      writeLog('warning', 'The last run of fleet-audit is too old to use', { generatedAt });
      return [];
    }
    return sections.network.addresses.value
      .flatMap(({ scope, prefix_length: prefix, ...rest }) =>
        scope === 'public' || scope === 'tailnet' || scope === 'private' ? [{ ...rest, prefix, scope }] : [],
      )
      .sort(
        (first, second) =>
          shownScopes.indexOf(first.scope) - shownScopes.indexOf(second.scope) ||
          addressFamilies.indexOf(first.family) - addressFamilies.indexOf(second.family),
      );
  } catch (error) {
    // The setup works without it: the owner can add addresses on the machine's page.
    writeLog('warning', 'The output of fleet-audit could not be read', { error: describeError(error) });
    return [];
  }
}
