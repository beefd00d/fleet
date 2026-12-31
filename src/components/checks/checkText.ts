import type { CheckSeverity, ShownCheck } from '../../shared';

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

export interface SilentGroup {
  machineId: string;
  machineName: string;
  note: string;
  unknownSince: string | null;
  isUnknownTooLong: boolean;
  titles: string[];
}

/** A machine that does not answer has the same reason for every check, so it is one entry. */
export function splitChecks(checks: readonly ShownCheck[]): { shown: ShownCheck[]; silent: SilentGroup[] } {
  const isSilent = ({ state, differences }: ShownCheck) => state === 'unknown' && differences.length === 0;
  const silent = new Map<string, SilentGroup>();
  for (const check of checks.filter(isSilent)) {
    const { machineId, machineName, title, unknownSince, isUnknownTooLong } = check;
    const note = check.note ?? 'No reason is known';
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
  return { shown: checks.filter((check) => !isSilent(check)), silent: [...silent.values()] };
}
