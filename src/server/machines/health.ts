import { notMonitoredText, type HealthStatus, type MachineLifecycle } from '../../shared';

/** `offline` is a machine that may be switched off, and is. It is no fault. */
export type ShownStatus = HealthStatus | Exclude<MachineLifecycle, 'active'> | 'offline';

export interface MachineStatus {
  status: ShownStatus;
  /** Also with `at_risk`, which hides it otherwise. */
  isDown: boolean;
  /** Everything that is wrong, the worst first. */
  reasons: string[];
  /** The one of the reasons that says why nobody knows whether it is online now, such as only old data. */
  unknownReason: string | null;
}

const lifecycleReasons: Record<Exclude<MachineLifecycle, 'active'>, string> = {
  unassigned: 'Paid for, but not in use yet',
  awaiting_ip: 'Fleet needs its address to continue',
  draft: 'Added, but not set up yet',
  bootstrapping: 'Its setup is running',
  failed: 'Its setup failed',
  retired: 'No longer in use',
};

/** What an outside service says about one machine. */
export interface SourceState {
  /** The name of the service, for the owner. */
  label: string;
  /** Null when it does not say. */
  isUp: boolean | null;
  readAt: Date;
  /** `old` is older than its schedule explains, and `off` when the owner has switched off reading it. Only `current` says how the machine is now. */
  age: 'current' | 'old' | 'off';
}

export interface MachineFacts {
  lifecycle: MachineLifecycle;
  alwaysOn: boolean;
  sources: SourceState[];
  /** Findings of the checks, as short sentences. */
  criticals: string[];
  /** Everything else that needs the owner. */
  warnings: string[];
  /** What the owner should do some time. It changes no status. */
  tasks: string[];
  /** Readings that are further apart are about different moments, so the newer one counts and they do not disagree. */
  comparableMilliseconds: number;
}

const listLabels = (sources: SourceState[]) => sources.map(({ label }) => label).join(' and ');
const says = (sources: SourceState[]) => (sources.length === 1 ? 'says' : 'say');

/** What the services say about up and down at about the same moment. */
function compareSources(sources: SourceState[], comparableMilliseconds: number) {
  const telling = sources.filter(({ age, isUp }) => age === 'current' && isUp !== null);
  const newest = Math.max(...telling.map(({ readAt }) => readAt.getTime()));
  const compared = telling.filter(({ readAt }) => newest - readAt.getTime() <= comparableMilliseconds);
  return { up: compared.filter(({ isUp }) => isUp), down: compared.filter(({ isUp }) => !isUp) };
}

/** Why nothing is known, or null. */
function explainUnknown(sources: SourceState[]): string | null {
  if (sources.length === 0) return notMonitoredText;
  const old = sources.filter(({ age }) => age === 'old');
  if (old.length > 0) return `Only outdated data from ${listLabels(old)}`;
  if (sources.every(({ age }) => age === 'off')) return `Reading ${listLabels(sources)} is turned off`;
  return `${listLabels(sources)} ${says(sources)} nothing about whether it is online`;
}

/**
 * The rules of section 8 of the spec, in their order. The first that fits gives the status, and the reasons are those of all.
 *
 * Down needs every service that knows anything now to say so. The spec names two, but one of them can be missing or stopped.
 */
export function describeStatus(facts: MachineFacts): MachineStatus {
  const { lifecycle, alwaysOn, sources, criticals, warnings, tasks, comparableMilliseconds } = facts;
  if (lifecycle !== 'active')
    return { status: lifecycle, isDown: false, reasons: [lifecycleReasons[lifecycle]], unknownReason: null };

  const { up, down } = compareSources(sources, comparableMilliseconds);
  const isDown = down.length > 0 && up.length === 0;
  if (isDown && !alwaysOn) {
    const reasons = ['Switched off or unreachable. It is not always on'];
    return { status: 'offline', isDown: false, reasons, unknownReason: null };
  }
  // A machine that is just being switched off is noticed by one service before the other.
  const disagreement =
    up.length > 0 && down.length > 0 && alwaysOn
      ? `${listLabels(up)} ${says(up)} that it is online, and ${listLabels(down)} that it is offline`
      : null;
  const isKnown = up.length > 0 || down.length > 0;
  const unknown = isKnown ? null : explainUnknown(sources);

  const problems = [
    ...criticals,
    ...(isDown ? [`Offline, ${says(down)} ${listLabels(down)}`] : []),
    ...(disagreement ? [disagreement] : []),
    ...warnings,
  ];
  if (problems.length === 0) {
    return unknown
      ? { status: 'unknown', isDown, reasons: [unknown, ...tasks], unknownReason: unknown }
      : {
          status: 'healthy',
          isDown,
          reasons: [`Online, ${says(up)} ${listLabels(up)}`, ...tasks],
          unknownReason: null,
        };
  }
  const status = criticals.length > 0 ? 'at_risk' : isDown ? 'down' : 'warning';
  // Without any service there is nothing old that the owner could take for new.
  const unknownReason = sources.length > 0 ? unknown : null;
  return { status, isDown, reasons: [...problems, ...(unknownReason ? [unknownReason] : []), ...tasks], unknownReason };
}
