import { createHash } from 'node:crypto';
import { globSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { expect, it } from 'vitest';
import {
  fillTemplate,
  isWrittenWhole,
  ownFirewallFiles,
  readFirewallTemplates,
  type FirewallOfMachine,
} from '../../src/server/checks/ownFirewallFiles';
import { packagedAfter6Rules, packagedAfterRules } from '../../src/server/checks/packagedUfwFiles';

const templates = readFirewallTemplates('bootstrap');
const hashOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const fill = (name: string, machine: Partial<FirewallOfMachine> = {}) =>
  fillTemplate(name, templates.get(name) ?? '', { isLocked: true, isWeb: true, isCentral: false, ...machine });

const folder = '/etc/ufw/';
/** The files of UFW that one task writes, with the values of its loop. */
function listWritten(task: string): string[] {
  const [, loop = ''] = task.split(/^ +loop:/m);
  const names = [...loop.matchAll(/(?:file: |[[\s,])([\w.]+\.(?:init|rules|conf))\b/g)].map(([, name = '']) => name);
  return [...task.matchAll(/^ +(?:path|dest): "?(\/etc\/ufw\/[^"\n]+)"?$/gm)].flatMap(([, path = '']) =>
    /\{\{ item(\.file)? \}\}/.test(path) ? names : [path.slice(folder.length)],
  );
}

it('knows every file of UFW that a role writes', () => {
  const tasks = globSync('bootstrap/**/{tasks,handlers}/*.yml', { exclude: ['bootstrap/.venv/**'] }).flatMap((file) =>
    readFileSync(file, 'utf8').split(/^ *- name: /m),
  );
  expect([...new Set(tasks.flatMap(listWritten))].sort()).toEqual([...ownFirewallFiles].sort());
});

it('knows every program of the roles that has to do with the files of UFW', () => {
  const programs = globSync('bootstrap/roles/*/{files,templates}/*').filter((file) =>
    /\/etc\/ufw\b/.test(readFileSync(file, 'utf8')),
  );
  // They read these files, or put back a copy of all of them. One that writes something new belongs in `ownFirewallFiles`.
  expect(programs.map((file) => basename(file)).sort()).toEqual([
    'fleet-audit',
    'fleet-firewall-rules',
    'fleet-rollback',
  ]);
});

it('fills in every template, and nothing that it does not know', () => {
  expect([...templates.keys()]).toEqual(ownFirewallFiles);
  for (const name of ownFirewallFiles) {
    expect(fill(name)).toMatch(isWrittenWhole(name) ? /^#!/ : /# END fleet\n$/);
    for (const unknown of ['{{ something_new }}', '{% if something_new %}\nx\n{% endif %}\n', '{% set x = 1 %}'])
      expect(fillTemplate(name, unknown, { isLocked: true, isWeb: true, isCentral: false })).toBeNull();
  }
});

it('has the files of the package, and makes of them what the roles left on a real machine', () => {
  expect([packagedAfterRules, packagedAfter6Rules].map(hashOf)).toEqual(['c1be61c17e850ea1', 'ee5f2e14d2ae6c33']);
  expect(['after.rules', 'after6.rules'].map((name) => hashOf(fill(name) ?? ''))).toEqual([
    '7bae3a3d36c8ef92',
    '15071d7330abd62c',
  ]);
});

it('opens the web ports and the way of the worker only where the role does', () => {
  const web = '--ctorigdstport 443';
  const worker = '-i br-fleet-worker';
  expect(fill('after.rules')).toContain(web);
  expect(fill('after.rules', { isWeb: false })).not.toContain(web);
  expect(fill('after.rules')).not.toContain(worker);
  expect(fill('after.rules', { isCentral: true })).toContain(worker);
  expect(fill('after6.rules', { isCentral: true })).not.toContain(worker);
  const vars = readFileSync('bootstrap/roles/firewall/vars/main.yml', 'utf8');
  expect(vars).toContain('firewall_worker_bridge: br-fleet-worker');
});
