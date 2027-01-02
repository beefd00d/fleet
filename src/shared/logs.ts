import { z } from 'zod';
import { idSchema } from './formats';

// What the packages about logs share. Lines of logs are never saved for long: VictoriaLogs keeps them.

/** Only a machine with this role becomes a log server. */
export const logRoleCode = 'log';

/** The gateway in front of VictoriaLogs, on the tailnet address of a log machine. Also in `docs/security.md`. */
export const logGatewayPort = 9427;
/** Takes the lines of TrueNAS, which can send only syslog. */
export const logSyslogPort = 5514;
/** Each holds a full copy. More would only cost space. */
export const mostLogServers = 2;

const largestPort = 65_535;

export const logServerSchema = z.strictObject({
  machineId: idSchema,
  /** The IPv4 address of the machine on the tailnet, as it was when the other machines were told. */
  address: z.ipv4(),
  port: z.int().min(1).max(largestPort),
});
export type LogServer = z.infer<typeof logServerSchema>;

/** The first is asked first. A new one goes to the end, because vlagent can lose what waits when the order changes. */
export const logServersSchema = z.array(logServerSchema).max(mostLogServers);

/**
 * Each machine writes this line to its journal every 5 minutes, as the program `logSignProgram`. A quiet machine writes nothing else for
 * longer than `silentMinutes`. The role `logs` has the same text.
 */
export const logSignText = 'This machine sends its logs';
export const logSignProgram = 'fleet-log-sign';
export const silentMinutes = 15;
/** A log server that fails again and again for this long is a finding, and it ends after as long without a failure. */
export const unsteadyMinutes = 60;

/** What the counts are about. */
export const errorCountHours = 24;
/** A group that was not there in the days before this is new. */
export const knownGroupDays = 7;
export const mostErrorGroups = 50;
/** So long the lines that somebody asked for stay in Fleet. */
export const readingMinutes = 60;

const longestService = 300;
const longestPattern = 2000;
export const ignoreScopes = ['service', 'machine', 'everywhere'] as const;
export type IgnoreScope = (typeof ignoreScopes)[number];

/** Only a group that Fleet has shown can be hidden, so nobody writes a pattern. */
export const hideErrorSchema = z.strictObject({
  machineId: idSchema,
  service: z.string().max(longestService),
  pattern: z.string().max(longestPattern),
  scope: z.enum(ignoreScopes),
});
export type HideError = z.infer<typeof hideErrorSchema>;
export const ignoreRuleIdSchema = z.strictObject({ ruleId: idSchema });
