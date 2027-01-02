import { createHash } from 'node:crypto';
import {
  readAuditCheck,
  unexpectedAnswer,
  type AddressFamily,
  type Audit,
  type AuditAnswer,
  type AuditCheckName,
  type AuditValue,
  type CheckKey,
  type CheckSeverity,
  type Harm,
  type LogServer,
  type TrueNasData,
  type TrueNasSnapshot,
  type HomePortsSnapshot,
  type SftpProblem,
  type SftpSnapshot,
  type SftpSpace,
  type WatchedFolder,
} from '../../shared';
import type { PublicSshHistory } from '../ssh/publicSshHistory';
import type { LogStoreState } from '../logs/logSnapshots';
import type { HardwareHistory } from '../hardware/hardwareSnapshot';
import type { SlowResult } from '../benchmarks/compareRuns';
import type { dnsRecord, machine, updateState } from '../database/schema';

/** Who made a thing, as far as the machine shows it. A job of Fleet may bring its own into the expected state, and nothing else. */
export type ItemOrigin = 'fleet' | 'fleet owner';

export interface ObservedItem {
  /** What it is. The same thing keeps it from one check to the next. */
  id: string;
  /** How it is, as the owner reads it. Another value of the same thing is another finding. */
  value: string;
  /** As in `CheckDifference`. */
  state?: string;
  /** As in `CheckDifference`. */
  harm?: Harm;
  /** It is still there, but nobody can see how bad it is now. What is open or accepted keeps its `state`. */
  isStateUnknown?: boolean;
  /** Only for a rule that holds everywhere. For a list it comes from the expected state. */
  expected: string | null;
  severity: CheckSeverity;
  meaning: string;
  /** That it may be a break-in. Comes after `meaning`, unless the owner has looked at it and said that it is not expected. */
  advice?: string;
  origin?: ItemOrigin;
  /** As in `CheckDifference`. */
  answeredAt?: string[];
  /** As in `CheckDifference`. */
  isIpv6Untested?: boolean;
}

/** What one check found. For a rule the items are what breaks it, and for a list everything that is there. */
export interface Observation {
  items: ObservedItem[];
  /** Why something could not be read, or null. What is missing from the items then says nothing. */
  problem: string | null;
  /** What was left out because nobody could look, or null. */
  notChecked: string | null;
  /** Nobody could look at any of it, so an empty list says nothing at all. */
  isBlind?: boolean;
  /** As in `Actual`. */
  isNotThere?: boolean;
  /** Whether this answer says nothing about a thing that was there before and is not in it now. */
  cannotTell?: (item: { id: string; value: string; answeredAt?: string[] | undefined }) => boolean;
}

/** The machine, as it answers now, does not have what the check is about. What that means depends on what was there before. */
export interface NotThere {
  notThere: string;
  /** The check that says it when this was there before, so that it is not said twice. */
  saidBy?: CheckKey;
}

export interface OutsideAnswer {
  address: string;
  family: AddressFamily;
  port: number;
  answer: 'open' | 'refused' | 'silent';
  /** An SSH server greets there. */
  isSsh: boolean;
}

/** What another machine saw of the public addresses. */
export interface OutsideLook {
  answers: OutsideAnswer[];
  /** Why addresses that should have been tried were not. */
  problems: string[];
  /** Addresses that nobody can try with the present settings. */
  notChecked: string[];
}

/** What `home_ports_check` saw at the public address of a home. The address is in none of it. */
export interface HomeLook {
  openPorts: HomePortsSnapshot['openPorts'];
  /** Why this look did not get to its end, or null. */
  problem: string | null;
  /** Why Fleet can never look at this home, or null. */
  notChecked: string | null;
}

/** What a look at SFTP storage found. Fleet has only the login there, so the other checks know nothing of it. */
export interface SftpLook {
  /** What is wrong with the login, which an earlier look can have found. */
  loginProblem: SftpProblem | null;
  /** Why this look did not find out what it looked for. */
  problem: string | null;
  space: SftpSpace | null;
  /** From the server or from the owner. Null when neither said it. */
  capacityGb: number | null;
  /** From this share on, the storage counts as nearly full. */
  fullPercent: number;
  folders: WatchedFolder[];
  /** Why a folder could not be read. */
  folderProblems: SftpSnapshot['folderProblems'];
  /** By path: those in which Fleet may not open everything. */
  foldersWithClosedParts: readonly string[];
}

/** The log server that runs on the machine. */
export interface OwnLogServer {
  /** When it last responded, if it does not respond now. */
  silentSince: string | null;
  /** Since when it fails again and again, or never responds. Null when that is no longer than `unsteadyMinutes`. */
  unsteadySince: string | null;
  /** Null when it did not say it this time. */
  store: LogStoreState | null;
  /** A short time ago it refused the lines of today, or its disk was too full. */
  wasRefusingLately: boolean;
  wasFullLately: boolean;
}

/** What the log servers say about the lines of a machine. */
export interface LogLook {
  /** Each that gets logs, in the order in which they are asked. */
  servers: {
    machineId: string;
    name: string;
    /** In the last day, or null when there was none. */
    lastLineAt: string | null;
    /** Why this server says nothing about the machine now, or null. */
    notChecked: string | null;
  }[];
  /** Why none of them can say anything about the machine, or null. */
  notChecked: string | null;
  /** Its lines with a time in the future on the log server that has most of them. Null when no log server could say it. */
  linesAhead: number | null;
  /** Null when this machine is no log server. */
  ownServer: OwnLogServer | null;
}

/** Everything that the checks of one machine are judged from. */
export interface Subject {
  machine: typeof machine.$inferSelect;
  roleCode: string | null;
  audit: Audit | { problem: string };
  outside: OutsideLook;
  /** Null in the checks of the machine itself. */
  homeLook: HomeLook | null;
  adminUser: string | undefined;
  /** Of all SSH keys that Fleet has or had. */
  fleetFingerprints: ReadonlySet<string>;
  /** Of the owner's own keys, which each setup adds. */
  adminFingerprints: ReadonlySet<string>;
  /** Of `fleet-restore-ssh` in this version, or null when it is not known. */
  restoreProgramHash: string | null;
  /** Of the files of UFW that the role `firewall` writes, by name. */
  firewallTemplates: ReadonlyMap<string, string>;
  /** Null when the machine should not install security updates by itself. */
  automaticUpdatesSince: Date | null;
  updates: typeof updateState.$inferSelect | undefined;
  /** Those that Fleet made for this machine. */
  records: { record: typeof dnsRecord.$inferSelect; name: string; address: string | null }[];
  publicAddresses: { address: string; family: AddressFamily }[];
  /** Null when this version of Fleet cannot read its list. */
  logServers: LogServer[] | null;
  /** The names of other machines that give the same `/etc/machine-id`. */
  sameMachineId: string[];
  /** Only for a TrueNAS system. */
  trueNas?: {
    data: TrueNasData | null;
    /** Why `data` says nothing about now, or null. */
    problem: string | null;
    /** The last look with a key of Fleet's own. Null without one. */
    own: TrueNasSnapshot | null;
  };
  /** Fleet never logs in there, so what others see from outside is all that there is. */
  isOnlyFromOutside?: boolean;
  /** What was slower than usual twice. Null in every check but that of the benchmarks. */
  slowResults: SlowResult[] | null;
  now: Date;
  /** As it was saved. `saveResults` judges it again before the other checks. */
  publicSsh: PublicSshHistory;
  /** `ssh_public_ports` has port 22 open to the internet, as a finding or accepted. `saveResults` sets it before the other checks. */
  isPort22Said: boolean;
  /** When the `fleet-audit` of the machine is older than that of this Fleet: both versions. Otherwise null. */
  oldAudit: { version: string; wanted: string } | null;
  /** The checks that could not run because of it. `saveResults` adds them, and judges `audit_program` after them. */
  missedByOldAudit: Set<CheckKey>;
  /** Whether an earlier check found the thing there, so that it is missing now and was not simply never installed. */
  wasThere: (key: CheckKey) => boolean;
  /** Null in every check but that of the logs, and when the machine does not send any. */
  logs: LogLook | null;
  /** What earlier looks at the hardware add. Null in every other check. */
  hardware: HardwareHistory | null;
  /** Null for everything that is no SFTP storage. */
  sftp: SftpLook | null;
}

/** Null when the check does not apply, by what the owner or Fleet decided. That the machine does not have something is `NotThere`, never null. */
export type Judge = (subject: Subject) => Observation | NotThere | null;

const longestShownText = 1000;
const longestId = 200;
export const mostItems = 500;

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');

/** Signs that a machine could use to make one text look like another: control characters and those that turn the direction. */
// oxlint-disable-next-line no-control-regex
const misleadingCharacters = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** A text of the machine as it can be shown. What is cut off or replaced still makes it another text. */
export function showText(text: string): string {
  const shown = text.replace(misleadingCharacters, '\ufffd').slice(0, longestShownText);
  return shown === text ? text : `${shown} (changed for this page, ${hashOf(text).slice(0, 16)})`;
}

export function makeId(kind: string, ...parts: string[]): string {
  const id = [kind, ...parts].join('|');
  return id.length <= longestId ? id : `${kind}|${hashOf(id)}`;
}

/** Stands for one thing in one state, so that nothing else can be accepted in its place. */
export const markOf = (id: string, value: string | null) => hashOf(JSON.stringify([id, value]));

/** Of a finding, whatever its value is. */
export const markOfId = (id: string) => markOf(id, null);

/** Findings of several checks about the same port are one piece of news. */
export const portId = (protocol: string, port: number | string, ...parts: string[]) =>
  makeId(`port:${protocol}/${port}`, ...parts);

/** The value of an opening for everybody. It is saved and compared, so its words never change. */
export const openToInternet = 'Open to the internet';
export const placeOf = ({ address, port }: Pick<OutsideAnswer, 'address' | 'port'>) => `${address} ${port}`;

/** A port that was open and that nobody tried this time may still be open. */
export function cannotTellFromOutside({ answers }: OutsideLook): NonNullable<Observation['cannotTell']> {
  const tried = new Set(answers.map(placeOf));
  return ({ answeredAt = [] }) => answeredAt.some((place) => !tried.has(place));
}
export const subjectOf = (id: string): string | null => (id.startsWith('port:') ? (id.split('|')[0] ?? null) : null);

/** The same for everything that it does not say, so that a page shows it once. */
export const unknownToOldAudit = 'The checks program on this machine is older than Fleet, so it does not report this';

/** The answers of the machine for one check, with everything that it could not say. */
export class Evidence {
  readonly problems: string[] = [];
  /** What nobody could look at, although the answer is whole. */
  readonly notes: string[] = [];

  constructor(readonly subject: Subject) {}

  /** Null when the machine did not say it, which is then a problem. */
  read<Name extends AuditCheckName>(name: Name): AuditValue<Name> | null {
    const answer = this.readIfPresent(name);
    if (answer !== 'absent' && answer !== 'missing') return answer;
    this.addProblem(this.describeAbsence(name, answer));
    return null;
  }

  /** Only an older program has an excuse. One of this version that leaves something out is named as it is. */
  private describeAbsence(name: AuditCheckName, answer: 'absent' | 'missing'): string {
    if (answer === 'absent') return `${name} is not on this machine`;
    return this.subject.oldAudit ? unknownToOldAudit : `${name} is not known to the fleet-audit of this machine`;
  }

  addMissing(name: AuditCheckName) {
    this.addProblem(this.describeAbsence(name, 'missing'));
  }

  /** `saidBy` counts only for `absent`, because no other check says that `fleet-audit` does not look for it. */
  notThere(name: AuditCheckName, answer: 'absent' | 'missing', saidBy?: CheckKey): NotThere {
    return { notThere: this.describeAbsence(name, answer), ...(answer === 'absent' && saidBy && { saidBy }) };
  }

  addProblem(problem: string) {
    if (!this.problems.includes(problem)) this.problems.push(problem);
  }

  /** `absent` when the machine does not have it, and `missing` when its `fleet-audit` does not look for it. */
  readIfPresent<Name extends AuditCheckName>(name: Name): AuditValue<Name> | 'absent' | 'missing' | null {
    const { audit, oldAudit } = this.subject;
    if (!('sections' in audit)) {
      this.addProblem(audit.problem);
      return null;
    }
    const answer: AuditAnswer<AuditValue<Name>> = readAuditCheck(audit, name);
    switch (answer.status) {
      case 'known':
        return answer.value;
      case 'partial':
        this.problems.push(`${name}: ${answer.problems.join('. ') || 'a part could not be read'}`);
        return answer.value;
      case 'unknown':
        this.addProblem(
          oldAudit && answer.reason === unexpectedAnswer ? unknownToOldAudit : `${name}: ${answer.reason}`,
        );
        return null;
      default:
        return answer.status;
    }
  }

  found(items: ObservedItem[], notChecked: string | null = null): Observation {
    const notes = [...new Set([...this.notes, ...(notChecked ? [notChecked] : [])])];
    return {
      items: limitItems(mergeSame(items)),
      problem: this.problems.length > 0 ? showText(this.problems.join('. ')) : null,
      notChecked: notes.join('. ') || null,
    };
  }
}

/** The same thing twice, such as over IPv4 and IPv6, is one. Two values of it are both kept, so that neither hides the other. */
function mergeSame(items: ObservedItem[]): ObservedItem[] {
  const merged = new Map<string, ObservedItem>();
  for (const item of items) {
    const present = merged.get(item.id);
    if (!present) merged.set(item.id, item);
    else if (!present.value.split('; ').includes(item.value)) {
      const { origin: _, ...rest } = present;
      const isSameOrigin = present.origin !== undefined && present.origin === item.origin;
      merged.set(item.id, {
        ...rest,
        value: [...present.value.split('; '), item.value].sort().join('; '),
        ...(isSameOrigin && { origin: present.origin }),
        ...((present.answeredAt ?? item.answeredAt) && {
          answeredAt: [...new Set([...(present.answeredAt ?? []), ...(item.answeredAt ?? [])])],
        }),
      });
    }
  }
  return [...merged.values()];
}

/** A machine that was taken over must not fill the database. */
function limitItems(items: ObservedItem[]): ObservedItem[] {
  const [first] = items;
  if (!first || items.length <= mostItems) return items;
  const rest = items.slice(mostItems).map(({ id, value }) => [id, value]);
  return [
    ...items.slice(0, mostItems),
    {
      id: 'more',
      value: `${rest.length} more, which do not fit here (${hashOf(JSON.stringify(rest)).slice(0, 16)})`,
      expected: null,
      severity: first.severity,
      meaning: 'There are far more entries than on a typical machine. Check the machine itself.',
    },
  ];
}
