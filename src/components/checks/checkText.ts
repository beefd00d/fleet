import type { CheckKey, CheckSeverity, ShownCheck } from '../../shared';

export const severityLabels: Readonly<Record<CheckSeverity, string>> = {
  critical: 'Critical',
  warning: 'Warning',
  notice: 'Notice',
};
export const severityColors: Readonly<Record<CheckSeverity, string>> = {
  critical: 'red',
  warning: 'orange',
  notice: 'blue',
};

/** In the tag of a check. One with something open shows how bad that is. */
export const stateLabels: Readonly<Record<ShownCheck['state'], string>> = {
  changed: 'Changed',
  ok: 'As expected',
  unknown: 'Unknown',
  not_reviewed: 'Not reviewed',
  not_checked: 'Not checked',
};

/** What is in a list that waits for the owner. The title of its check says that it is as expected, which nobody knows yet. */
export const reviewNames: Readonly<Partial<Record<CheckKey, string>>> = {
  ssh_keys: 'SSH keys',
  firewall_rules: 'Firewall rules',
  exposure_from_outside: 'Ports that respond from outside',
  exposure_programs: 'Programs that listen on a public address',
  exposure_containers: 'Public container ports',
  accounts_logins: 'Users who can log in',
  accounts_sudo: 'Ways to become root',
};

export interface SilentGroup {
  machineId: string;
  machineName: string;
  note: string;
  unknownSince: string | null;
  isUnknownTooLong: boolean;
  titles: string[];
}

export interface ReviewGroup {
  machineId: string;
  machineName: string;
  checks: ShownCheck[];
}

/** A machine that does not answer has the same reason for every check, so it is one entry. So are its lists that wait for the owner. */
export function splitChecks(checks: readonly ShownCheck[]): {
  shown: ShownCheck[];
  silent: SilentGroup[];
  toReview: ReviewGroup[];
} {
  const isSilent = ({ state, differences }: ShownCheck) => state === 'unknown' && differences.length === 0;
  const silent = new Map<string, SilentGroup>();
  for (const check of checks.filter(isSilent)) {
    const { machineId, machineName, title, unknownSince, isUnknownTooLong } = check;
    const note = check.note ?? 'Reason unknown';
    const group = silent.get(`${machineId} ${note}`);
    if (group) {
      group.titles.push(title);
      group.isUnknownTooLong ||= isUnknownTooLong;
    } else {
      silent.set(`${machineId} ${note}`, {
        machineId,
        machineName,
        note,
        unknownSince,
        isUnknownTooLong,
        titles: [title],
      });
    }
  }
  // A list can have findings, or a part that cannot be read, and still wait for the owner.
  const toReview = new Map<string, ReviewGroup>();
  for (const check of checks.filter(({ review }) => review)) {
    const { machineId, machineName, state } = check;
    const group = toReview.get(machineId) ?? { machineId, machineName, checks: [] };
    group.checks.push({ ...check, differences: [], state: state === 'changed' ? 'not_reviewed' : state });
    toReview.set(machineId, group);
  }
  return {
    shown: checks
      .filter((check) => !isSilent(check) && (!check.review || check.differences.length > 0))
      .map((check) => ({ ...check, review: null })),
    silent: [...silent.values()],
    toReview: [...toReview.values()],
  };
}
