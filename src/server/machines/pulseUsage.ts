import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { findSetupExclusion, isProxmoxNode, setupJobTypes } from '../../shared';
import type { Reader } from '../database/connection';
import { job, machine, role, snapshot, trafficPeriod } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { jobParametersSchema } from '../jobs/jobParameters';
import { readPollState } from '../integrations/integrationHealth';
import { pulseKey } from '../integrations/pulse';
import { describePulseAccess, unreadablePulseProblem, type PulseSettings } from '../integrations/pulseAccess';
import { getWebSettings } from '../settings';
import { findCountedInterfaces } from '../traffic/countedInterfaces';
import { isOnTailnet } from './tailnet';
import { countTraffic, toTerabytes } from './traffic';

const shownPeriods = 13;
const hundredPercent = 100;

const amount = z.number().nonnegative().nullable();
/** What the page of a machine shows of a `PulseSnapshot`. */
const pulseSnapshotSchema = z.object({
  isUp: z.boolean().nullable(),
  cpuPercent: amount,
  memoryUsedBytes: amount,
  memoryTotalBytes: amount,
  diskUsedBytes: amount,
  diskTotalBytes: amount,
  threads: amount,
  startedAt: z.iso.datetime().nullable(),
  reportedAt: z.iso.datetime().nullable(),
  gatewayInterface: z.string().nullable(),
  networks: z.array(
    z.object({
      name: z.string(),
      addresses: z.array(z.string()),
      receivedBytes: z.number(),
      sentBytes: z.number(),
    }),
  ),
  alerts: z.array(
    z.object({
      id: z.string(),
      severity: z.enum(['critical', 'warning']),
      message: z.string(),
      since: z.iso.datetime().nullable(),
    }),
  ),
});

/** The home gateway takes the logins of Fleet into the home. Nothing of the home goes out through it. */
export const offTailnetNote =
  'This machine is not on the tailnet, and Pulse can only be reached there. A machine behind a home gateway needs Tailscale of its own for it';

const findTarget = (database: Reader, machineId: string) =>
  database
    .select({ target: machine, mainRoleCode: role.code })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .where(eq(machine.id, machineId))
    .get();

/** Why Fleet cannot connect a machine to Pulse with a job of its own, or null. */
export function findPulseProblem(database: Reader, machineId: string, settings: PulseSettings): string | null {
  const found = findTarget(database, machineId);
  if (!found) return 'This machine no longer exists';
  const { target, mainRoleCode } = found;
  if (target.isCentral)
    return 'Fleet never changes the machine that it runs on. Your workstation installs the agent there';
  const exclusion = findSetupExclusion(target.kind, mainRoleCode);
  if (exclusion) return exclusion;
  if (target.lifecycle !== 'active' || target.manageLevel !== 'manage') {
    return 'Set the machine up first. The setup also connects it to Pulse';
  }
  const { state } = describePulseAccess(settings);
  if (state === 'unreadable') return unreadablePulseProblem;
  if (state === 'missing') return 'Pulse is not connected to Fleet yet. See Settings > Integrations';
  return isOnTailnet(database, machineId) ? null : offTailnetNote;
}

/** What kept the last setup from connecting the machine to Pulse, until a later job does it or the machine reports by itself. */
function readConnectionProblem(database: Reader, machineId: string, reportedAt: string | null): string | null {
  const last = database
    .select()
    .from(job)
    .where(
      and(
        eq(job.machineId, machineId),
        eq(job.status, 'succeeded'),
        inArray(job.type, [...setupJobTypes, 'install_pulse_agent']),
      ),
    )
    .orderBy(desc(job.finishedAt))
    .limit(1)
    .get();
  const hasReportedSince = Boolean(reportedAt && last?.finishedAt && new Date(reportedAt) > last.finishedAt);
  return hasReportedSince ? null : (jobParametersSchema.safeParse(last?.parameters).data?.optionalStepProblem ?? null);
}

const formatDay = (moment: Date) =>
  new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: getWebSettings().FLEET_TIMEZONE }).format(moment);
const formatIso = (text: string | null) => text && formatMoment(new Date(text));

/** How busy a machine is and what it has sent and received. Only from the database, so it also works without Pulse. */
export function readPulseUsage(database: Reader, machineId: string, settings: PulseSettings, now = new Date()) {
  const found = findTarget(database, machineId);
  if (!found) return null;
  const { target, mainRoleCode } = found;
  const row = database
    .select()
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, pulseKey)))
    .get();
  const known = pulseSnapshotSchema.safeParse(row?.payload).data;
  const { oldestAcceptable } = readPollState(database, 'pulse');
  const { state, agentAddress } = describePulseAccess(settings);

  const { trafficAllowanceTb: allowanceTb, trafficCounting: counting, trafficResetDay: resetDay } = target;
  const periods = database
    .select()
    .from(trafficPeriod)
    .where(eq(trafficPeriod.machineId, machineId))
    .orderBy(desc(trafficPeriod.periodStart))
    .limit(shownPeriods)
    .all()
    .map(({ id, periodStart, periodEnd, bytesIn, bytesOut, complete }) => {
      const countedTb = toTerabytes(countTraffic({ bytesIn, bytesOut }, counting));
      return {
        id,
        start: formatDay(periodStart),
        end: formatDay(periodEnd),
        isRunning: periodStart <= now && now < periodEnd,
        inTb: toTerabytes(bytesIn),
        outTb: toTerabytes(bytesOut),
        countedTb,
        percent: allowanceTb ? Math.floor((countedTb * hundredPercent) / allowanceTb) : null,
        isComplete: complete,
      };
    });
  const counted = known ? findCountedInterfaces(known, target.hosting) : [];
  return {
    pulse: { state, address: agentAddress },
    isCentral: target.isCentral,
    isProxmoxNode: isProxmoxNode(mainRoleCode),
    isAtHome: target.hosting === 'home',
    installProblem: findPulseProblem(database, machineId, settings),
    connectionProblem: readConnectionProblem(database, machineId, known?.reportedAt ?? null),
    usage:
      row && known
        ? {
            isUp: known.isUp,
            cpuPercent: known.cpuPercent,
            threads: known.threads,
            memoryUsedBytes: known.memoryUsedBytes,
            memoryTotalBytes: known.memoryTotalBytes,
            diskUsedBytes: known.diskUsedBytes,
            diskTotalBytes: known.diskTotalBytes,
            startedAt: formatIso(known.startedAt),
            reportedAt: formatIso(known.reportedAt),
            readAt: formatMoment(row.fetchedAt),
            isCurrent: oldestAcceptable !== null && now.getTime() - row.fetchedAt.getTime() <= oldestAcceptable,
            alerts: known.alerts.map((alert) => ({ ...alert, since: formatIso(alert.since) })),
          }
        : null,
    traffic: { allowanceTb, isUnmetered: target.trafficUnmetered, counting, resetDay, periods },
    countedInterfaces: counted.map(({ name }) => name),
  };
}
export type PulseUsage = NonNullable<ReturnType<typeof readPulseUsage>>;
