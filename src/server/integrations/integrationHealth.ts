import { eq } from 'drizzle-orm';
import { fleetTaskKeys, taskDefinitions, type IntegrationHealth, type MonitoringService } from '../../shared';
import type { Reader, Transaction } from '../database/connection';
import { integrationState } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { readOldestAcceptable, requestTask } from '../schedules/schedules';

/** The task that reads a service. */
export function pollOf(service: string) {
  const taskKey = fleetTaskKeys.find((key) => taskDefinitions[key].integration === service);
  if (!taskKey) throw new Error(`Nothing reads ${service}`);
  return taskKey;
}

export interface PollState {
  isEnabled: boolean;
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  problem: string | null;
  /** How old an answer may be, in milliseconds. Null while the service is not read. */
  oldestAcceptable: number | null;
}

export function readPollState(database: Reader, service: MonitoringService): PollState {
  const state = database.select().from(integrationState).where(eq(integrationState.integration, service)).get();
  const longest = state?.enabled === false ? null : readOldestAcceptable(database, pollOf(service));
  return {
    isEnabled: longest !== null,
    lastAttemptAt: state?.lastAttemptAt ?? null,
    lastSuccessAt: state?.lastSuccessAt ?? null,
    problem: state?.problem ?? null,
    oldestAcceptable: longest,
  };
}

/** After its access was saved: what was wrong before says nothing about the new one. */
export function readSoon(transaction: Transaction, service: 'pulse' | 'tailscale', actor: string) {
  transaction.update(integrationState).set({ problem: null }).where(eq(integrationState.integration, service)).run();
  requestTask(transaction, { taskKey: `${service}_read`, machineId: null, actor });
}

/** How reading a service goes, for a page. */
export function readIntegrationHealth(
  database: Reader,
  service: MonitoringService,
  now = new Date(),
): IntegrationHealth {
  const { isEnabled, lastAttemptAt, lastSuccessAt, problem, oldestAcceptable } = readPollState(database, service);
  return {
    key: service,
    isEnabled,
    lastAttemptAt: lastAttemptAt && formatMoment(lastAttemptAt),
    lastSuccessAt: lastSuccessAt && formatMoment(lastSuccessAt),
    problem,
    isOutdated:
      lastSuccessAt !== null && oldestAcceptable !== null && now.getTime() - lastSuccessAt.getTime() > oldestAcceptable,
  };
}
