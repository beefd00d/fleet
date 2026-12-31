import type { OwnerRule } from './fixes';
import type { firewallTypes } from './values';

/** The tab Firewall of a machine, ready to show. Texts of the machine are cut and without control characters. */

export interface ShownRule {
  /** Stands for exactly this rule. Send it back to change it. */
  mark: string;
  text: string;
  comment: string | null;
  /** `other` for a rule that Fleet did not make. */
  madeBy: 'fleet' | 'owner' | 'other';
  /** It lets something in, and no program on the machine listens there. */
  isUnused: boolean;
  /** Why it cannot be removed here, or null. */
  problem: string | null;
  /** What the form starts from. Null when it has something that the form does not know, or is not the owner's. */
  form: OwnerRule | null;
}

export interface ShownPort {
  key: string;
  protocol: string;
  port: number;
  program: string;
  /** Where it listens, such as "All addresses". */
  place: string;
  /** Who gets through the firewall, as a phrase. */
  allowed: string;
  isOpenToEverybody: boolean;
  answered: 'yes' | 'no' | 'not_checked';
  /** It answered from outside, and nobody has said that this is right. */
  isUnexpected: boolean;
}

export interface FirewallPage {
  type: (typeof firewallTypes)[number];
  isActive: boolean | null;
  startsAtBoot: boolean | null;
  defaultIn: string | null;
  defaultOut: string | null;
  logging: string | null;
  coversIpv6: boolean | null;
  hasDockerRules: boolean | null;
  rules: ShownRule[];
  /** Null when the machine did not say what listens. */
  ports: ShownPort[] | null;
  /** Why the rules cannot be changed here, or null when they can. */
  problem: string | null;
  /** The owner changes them on the machine itself. */
  hasCommands: boolean;
  checkedAt: string;
}

export const machineFirewallStates = ['on', 'off', 'changed', 'not_applicable'] as const;
/** For the dashboard. Null while Fleet does not know it. */
export type MachineFirewall = (typeof machineFirewallStates)[number] | null;

/** The command that makes a rule by hand. Every part has passed `ownerRuleSchema`, so nothing in it is more than a word. */
export function writeUfwCommand({ action, protocol, port, source }: OwnerRule): string {
  return [
    // The first rule that fits counts, so one that refuses has to come before those that let in.
    `sudo ufw ${action === 'deny' ? 'prepend deny' : 'allow'}`,
    ...(protocol === 'any' ? [] : [`proto ${protocol}`]),
    `from ${source ?? 'any'} to any`,
    ...(port === null ? [] : [`port ${port}`]),
    "comment 'fleet owner'",
  ].join(' ');
}
