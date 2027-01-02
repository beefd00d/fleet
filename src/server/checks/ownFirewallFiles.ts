import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fleetSshPort, type AddressFamily, type CheckDifference } from '../../shared';
import { toExpected, type ExpectedItem } from './compare';
import { itemOfFile } from './judges/firewall';
import type { ObservedItem } from './observation';
import { packagedAfter6Rules, packagedAfterRules } from './packagedUfwFiles';

const templates = 'roles/firewall/templates';

interface OwnFile {
  template: string;
  /** Only for a file of the package to which the role adds a block. It writes the others whole. */
  block?: { family: AddressFamily; packaged: string };
}

/** Every file in `/etc/ufw` that the roles write without a command of UFW. A test compares this list with the roles. */
const ownFiles: ReadonlyMap<string, OwnFile> = new Map<string, OwnFile>([
  ['before.init', { template: 'before.init.j2' }],
  ['after.init', { template: 'after.init.j2' }],
  ['after.rules', { template: 'docker-rules.j2', block: { family: 'ipv4', packaged: packagedAfterRules } }],
  ['after6.rules', { template: 'docker-rules.j2', block: { family: 'ipv6', packaged: packagedAfter6Rules } }],
]);
export const ownFirewallFiles: readonly string[] = [...ownFiles.keys()];

/** The role puts such a file right again, whatever was changed in it. In the others it only replaces its block. */
export const isWrittenWhole = (name: string) => ownFiles.has(name) && !ownFiles.get(name)?.block;

/** What Ansible writes for `ansible_managed`. */
const managedMark = 'Ansible managed';
const workerBridge = 'br-fleet-worker';

const comment = /\{#.*?#\}\n?/gs;
const condition = /\{% if (.+?) %\}\n(.*?)\{% endif %\}\n/gs;
const loop = /\{% for (\w+) in \[([^\]]*)\] %\}\n(.*?)\{% endfor %\}\n/gs;

/** What the templates ask of a machine. */
export interface FirewallOfMachine {
  isLocked: boolean;
  /** It may answer the internet on the web ports. */
  isWeb: boolean;
  isCentral: boolean;
  sshPort?: number | undefined;
}

/** The templates of this version, by the name of the file. Empty where the roles are not beside Fleet. */
export function readFirewallTemplates(directory: string): ReadonlyMap<string, string> {
  try {
    return new Map(
      [...ownFiles].map(([name, { template }]) => [name, readFileSync(join(directory, templates, template), 'utf8')]),
    );
  } catch {
    return new Map();
  }
}

/** What the role makes of the file with this name, or null when its template has something that this does not know. */
export function fillTemplate(
  name: string,
  template: string,
  { isLocked, isWeb, isCentral, sshPort = fleetSshPort }: FirewallOfMachine,
): string | null {
  const block = ownFiles.get(name)?.block;
  const conditions = new Map([
    ['not fleet_is_locked_down | bool', !isLocked],
    ['firewall_is_web', isWeb],
    [
      "fleet_firewall_allows_worker_ssh | bool and docker_rules_family == 'ipv4'",
      isCentral && block?.family === 'ipv4',
    ],
  ]);
  const text = template
    .replace(comment, '')
    .replace(condition, (whole, question: string, content: string) => {
      const isTrue = conditions.get(question);
      return isTrue === undefined ? whole : isTrue ? content : '';
    })
    .replace(loop, (_whole, variable: string, values: string, content: string) =>
      values
        .split(', ')
        .map((value) => content.replaceAll(`{{ ${variable} }}`, value))
        .join(''),
    )
    .replaceAll('{{ ansible_managed }}', managedMark)
    .replaceAll('{{ firewall_worker_bridge }}', workerBridge)
    .replaceAll('{{ fleet_ssh_port }}', String(sshPort));
  if (/\{[{%#]/.test(text)) return null;
  return block ? `${block.packaged}# BEGIN fleet\n${text}# END fleet\n` : text;
}

/**
 * Expects the files that are, to the last character, what the role `firewall` of this version writes on this machine. That proves by
 * itself who made them, so it also counts after the installer, and for what was a finding before. A file of the package in which somebody
 * changed anything else is never one of them, and neither is the content that the owner rejected in `open`.
 */
export function adoptOwnFiles(
  expected: readonly ExpectedItem[],
  items: readonly ObservedItem[],
  {
    templates: known,
    open,
    ...machine
  }: { templates: ReadonlyMap<string, string>; open: readonly CheckDifference[] } & FirewallOfMachine,
): ExpectedItem[] {
  const wanted = [...known].flatMap(([name, template]) => {
    const text = fillTemplate(name, template, machine);
    return text === null ? [] : [itemOfFile(name, createHash('sha256').update(text).digest('hex'))];
  });
  const isRejected = (item: ObservedItem) =>
    open.some(({ id, actual, isRejected: byOwner }) => byOwner && id === item.id && actual === item.value);
  const own = items.filter(
    (item) => !isRejected(item) && wanted.some(({ id, value }) => item.id === id && item.value === value),
  );
  return [...expected.filter((entry) => !own.some(({ id }) => id === entry.id)), ...own.map(toExpected)];
}
