import { isRented, isServer, type MachineFirewall, type TrueNasUpdates, type WaitingUpdates } from '../../shared';
import type { MachineSummary } from '../../server/machines/listMachines';

export const unknownText = 'Unknown';
const unnamedText = 'No name yet';

export const machineTitle = ({ name }: { name: string | null }) => name ?? unnamedText;

/** Where there is nothing to know, which is not the same as unknown. */
export const notApplicableText = '-';

/** The page of a machine and of a guest shows only the sizes, without `usage`. */
type Specs = Pick<MachineSummary, 'threads' | 'ramMb' | 'diskTotalGb'> & Partial<Pick<MachineSummary, 'usage'>>;

const bytesPerGigabyte = 1024 ** 3;
const megabytesPerGigabyte = 1024;

/** The dashboard shows no specs for what is no server. */
export const specText = (machine: MachineSummary, write: (specs: Specs) => string) =>
  isServer(machine.kind) ? write(machine) : notApplicableText;

export const providerText = (machine: MachineSummary) =>
  machine.providerName ?? (isRented(machine) ? unknownText : notApplicableText);

/** Such as `3.1 / 4.8 GB`. Only the size while nothing says how much is used. */
const usedOf = (usedBytes: number | null | undefined, totalGigabytes: string) =>
  usedBytes === null || usedBytes === undefined
    ? `${totalGigabytes} GB`
    : `${(usedBytes / bytesPerGigabyte).toFixed(1)} / ${totalGigabytes} GB`;

// Null means unknown and is never shown as 0.
export const threadsText = ({ threads }: Pick<Specs, 'threads'>) => (threads === null ? unknownText : String(threads));

export const processorText = ({ threads, usage }: Pick<Specs, 'threads' | 'usage'>) => {
  if (threads === null) return unknownText;
  const count = `${threads} ${threads === 1 ? 'thread' : 'threads'}`;
  return typeof usage?.cpuPercent === 'number' ? `${Math.round(usage.cpuPercent)}% of ${count}` : count;
};

export const memoryText = ({ ramMb, usage }: Pick<Specs, 'ramMb' | 'usage'>) =>
  ramMb === null ? unknownText : usedOf(usage?.memoryUsedBytes, (ramMb / megabytesPerGigabyte).toFixed(1));

export const diskText = ({ diskTotalGb, usage }: Pick<Specs, 'diskTotalGb' | 'usage'>) =>
  diskTotalGb === null ? unknownText : usedOf(usage?.diskUsedBytes, String(diskTotalGb));

const smallTerabytes = 10;
export const formatTerabytes = (terabytes: number) => terabytes.toFixed(terabytes < smallTerabytes ? 2 : 0);

/** The traffic of this billing period against the allowance. */
export function trafficText({
  kind,
  trafficTb,
  trafficAllowanceTb,
}: Pick<MachineSummary, 'kind' | 'trafficTb' | 'trafficAllowanceTb'>): string {
  if (!isServer(kind)) return notApplicableText;
  if (trafficTb === null) return trafficAllowanceTb === null ? unknownText : `Up to ${trafficAllowanceTb} TB`;
  return `${formatTerabytes(trafficTb)}${trafficAllowanceTb === null ? '' : ` / ${trafficAllowanceTb}`} TB`;
}

export function updatesText({ kind, updatesWaiting }: Pick<MachineSummary, 'kind' | 'updatesWaiting'>): string {
  if (!isServer(kind)) return notApplicableText;
  return describeWaiting(updatesWaiting);
}

/** TrueNAS replaces its whole system at once, so there is one version and no list of packages. */
export function describeTrueNasUpdate({ newVersion, problem, isCurrent }: TrueNasUpdates): string {
  if (problem || !isCurrent) return unknownText;
  return newVersion ? `Version ${newVersion}` : 'None';
}

const firewallTexts: Readonly<Record<NonNullable<MachineFirewall>, string>> = {
  on: 'On',
  off: 'Off',
  changed: 'Changed',
  not_applicable: notApplicableText,
};
export const firewallText = ({ firewall }: Pick<MachineSummary, 'firewall'>) =>
  firewall === null ? unknownText : firewallTexts[firewall];

/** Zero from old lists would look like a machine that has everything. */
export function describeWaiting(waiting: WaitingUpdates | null): string {
  const { security = null, other = null, areListsOld = false } = waiting ?? {};
  if (security === null && other === null) return unknownText;
  const parts = [...(security ? [`${security} security`] : []), ...(other ? [`${other} other`] : [])];
  if (areListsOld) return parts.length === 0 ? unknownText : `${parts.join(', ')} (outdated lists)`;
  return parts.join(', ') || 'None';
}

export const lastSeenText = ({ lastSeen }: Pick<MachineSummary, 'lastSeen'>) => lastSeen?.at ?? unknownText;

/** Of the last 24 hours. Without an answer of a log server it never says 0. */
export function logErrorsText({ kind, logErrors }: Pick<MachineSummary, 'kind' | 'logErrors'>): string {
  if (!isServer(kind) || logErrors === 'not_collected') return notApplicableText;
  if (logErrors === null) return unknownText;
  const count = logErrors.count.toLocaleString('en-US');
  if (logErrors.isOld) return `${count} (outdated)`;
  return logErrors.isPartial ? `${count} (part of the day)` : count;
}
