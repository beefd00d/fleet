import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fleetSshPort } from '../../shared';
import { toExpected, type ExpectedItem } from './compare';
import { itemOfFile } from './judges/firewall';
import type { ObservedItem } from './observation';

const templates = 'roles/firewall/templates';
/** The role `firewall` writes all of these. In the other files of UFW it only has a part. */
export const ownFirewallFiles = ['before.init', 'after.init'] as const;
/** What Ansible writes for `ansible_managed`. */
const managedMark = 'Ansible managed';
const whileOpen = /\{% if not fleet_is_locked_down \| bool %\}\n(.*?)\{% endif %\}\n/gs;

/** The templates of this version. Empty where the roles are not beside Fleet. */
export function readFirewallTemplates(directory: string): ReadonlyMap<string, string> {
  try {
    return new Map(
      ownFirewallFiles.map((name) => [name, readFileSync(join(directory, templates, `${name}.j2`), 'utf8')]),
    );
  } catch {
    return new Map();
  }
}

/** What Ansible makes of a template, or null when it has something that this does not know. */
export function fillTemplate(
  template: string,
  { isLocked, sshPort = fleetSshPort }: { isLocked: boolean; sshPort?: number | undefined },
): string | null {
  const text = template
    .replace(whileOpen, (_all, block: string) => (isLocked ? '' : block))
    .replaceAll('{{ ansible_managed }}', managedMark)
    .replaceAll('{{ fleet_ssh_port }}', String(sshPort));
  return /\{[{%]/.test(text) ? null : text;
}

/**
 * Expects the files that are, to the last character, what the role `firewall` of this version writes on this machine. That proves by
 * itself who made them, so it also counts after the installer, and for what was a finding before.
 */
export function adoptOwnFiles(
  expected: readonly ExpectedItem[],
  items: readonly ObservedItem[],
  {
    templates: known,
    ...machine
  }: { templates: ReadonlyMap<string, string>; isLocked: boolean; sshPort?: number | undefined },
): ExpectedItem[] {
  const wanted = [...known].flatMap(([name, template]) => {
    const text = fillTemplate(template, machine);
    return text === null ? [] : [itemOfFile(name, createHash('sha256').update(text).digest('hex'))];
  });
  const own = items.filter((item) => wanted.some(({ id, value }) => item.id === id && item.value === value));
  return [...expected.filter((entry) => !own.some(({ id }) => id === entry.id)), ...own.map(toExpected)];
}
