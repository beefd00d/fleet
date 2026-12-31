import { z } from 'zod';
import type { JsonValue } from './documents';
import { idSchema } from './formats';

// What the outside services tell about machines. Each integration checks its answers with Zod before it makes one of these.

/** How busy a machine is, from any integration that knows. Null for what it does not say. */
export interface UsageSnapshot {
  isUp: boolean | null;
  /** Of all processors together, from 0 to 100. */
  cpuPercent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  diskUsedBytes: number | null;
  diskTotalBytes: number | null;
  /** For the traffic: counted since the machine started, so a smaller value than before means a restart. */
  networks: { name: string; addresses: string[]; receivedBytes: number; sentBytes: number }[];
  /** When the machine started, as an ISO date. */
  startedAt: string | null;
  /** What the service itself warns about. */
  alerts: { id: string; severity: 'critical' | 'warning'; message: string; since: string | null }[];
}

/** A machine as the service knows it. */
export interface ExternalItem {
  externalId: string;
  name: string;
  /** Compared with the addresses in Fleet, to find the machine that it is. */
  addresses: string[];
  /** True when somebody else gave it its name, which then says nothing about which machine it is. */
  hasForeignName?: boolean;
  /** For the owner, in the list of what was found: words as keys, and moments as ISO dates. */
  details: { [key: string]: JsonValue };
}

export type HealthResult = { isWorking: true; version: string | null } | { isWorking: false; problem: string };

/** One outside service. A failure of one must never reach another, so each call has its own time limit of 10 seconds. */
export interface Integration<Snapshot = UsageSnapshot> {
  /** Also in `integration_state`, `integration_link`, `snapshot` and `discovered_item`. */
  key: string;
  health: (signal: AbortSignal) => Promise<HealthResult>;
  listExternal: (signal: AbortSignal) => Promise<ExternalItem[]>;
  /** Null when the service does not know the machine any more. */
  fetchSnapshot: (externalId: string, signal: AbortSignal) => Promise<Snapshot | null>;
}

/** For a page: how the polls of a service go. Moments are ready to show. */
export interface IntegrationHealth {
  key: string;
  isEnabled: boolean;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  problem: string | null;
  /** The last good answer is older than `oldestAcceptable` allows for its schedule. */
  isOutdated: boolean;
}

/** What says how machines are, by its key in the database. `network` is Fleet itself, which asks machines over the network. */
export const monitoringServices = {
  pulse: 'Pulse',
  tailscale: 'Tailscale',
  network: 'Network check',
  truenas: 'TrueNAS',
} as const;
export type MonitoringService = keyof typeof monitoringServices;

const wholeNumber = z.number('Enter a whole number').int('Enter a whole number').min(1, 'Enter 1 or more');
const percent = wholeNumber.max(100, 'Enter 100 or less');
const longestKeyWarningDays = 90;

/** The status of a machine that no service says anything about. */
export const notMonitoredText = 'Not monitored yet';

/** From where on a machine has the status `warning`. */
export const healthLimitsSchema = z.strictObject({
  diskPercent: percent,
  memoryPercent: percent,
  trafficPercent: percent,
  keyExpiryDays: wholeNumber.max(longestKeyWarningDays, `Enter ${longestKeyWarningDays} or less`),
});
export type HealthLimits = z.infer<typeof healthLimitsSchema>;

/** Those of the spec, until the owner changes them. */
export const firstHealthLimits: HealthLimits = {
  diskPercent: 85,
  memoryPercent: 95,
  trafficPercent: 80,
  keyExpiryDays: 14,
};

export const discoveredItemIdSchema = z.strictObject({ itemId: idSchema });
export const linkItemSchema = z.strictObject({ itemId: idSchema, machineId: idSchema });
export const linkIdSchema = z.strictObject({ linkId: idSchema });
