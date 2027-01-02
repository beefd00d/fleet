import {
  stopProgramsCommand,
  turnLingeringOnCommand,
  turnOffCommand,
  turnOnCommand,
} from '../../src/server/ssh/userCommands';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  guideLinks,
  scheduleLinkOf,
  setupLinkOf,
  setupScreens,
  type SetupScreen,
} from '../../src/components/guides/guideLinks';
import { findGuide, guides, joinGuides, searchGuides } from '../../src/components/guides/guides';
import { headingId, readGuideLink, type GuidePlace } from '../../src/components/guides/readGuide';
import {
  copyKeyCommand,
  joinCommand,
  joinCommandsToType,
  readFingerprintCommand,
  turnOnTailscaleSshCommand,
} from '../../src/components/bootstrap/setupCommands';
import { firstRoles } from '../../src/server/seed/roles';
import {
  defaultSshPort,
  describeTiming,
  fleetSshPort,
  fleetTaskKeys,
  machineTaskKeys,
  proxmoxPanelPort,
  tailscaleSshRule,
  taskDefinitions,
} from '../../src/shared';

const read = (path: string) => readFileSync(path, 'utf8');
const readFolder = (folder: string) =>
  readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file))
    .map((file) => read(join(folder, file)))
    .join('\n');

const installer = read('bootstrap/install.sh');
const screens = [
  ...['src/components', 'src/routes', 'src/shared'].map(readFolder),
  ...firstRoles.map(({ name }) => name),
]
  .join('\n')
  .replaceAll('&apos;', "'")
  .replaceAll("\\'", "'");

/** Stand for a value of the owner, which the screens fill in. */
const exampleValues = /\b(?:atlas|ubuntu|copper)\b/;
/** Buttons and headings of other websites, which no test here can check. */
const labelsElsewhere = [
  // Dokploy.
  'Add API key',
  'Full access',
  'MagicDNS',
  'HTTPS Certificates',
  'Disable key expiry',
  'QEMU Guest Agent',
];

const headingsOf = (text: string) => [...text.matchAll(/^## (.+)$/gm)].map(([, heading = '']) => headingId(heading));
const blocksOf = (text: string) => [...text.matchAll(/^ *```(.*)\n([\s\S]*?)^ *```$/gm)];
const withoutBlocks = (text: string) => text.replaceAll(/^ *```.*\n[\s\S]*?^ *```$/gm, '');

function findProblem({ guide: name, heading }: GuidePlace): string | null {
  const guide = findGuide(name);
  if (!guide) return `There is no guide ${name}`;
  return !heading || headingsOf(guide.text).includes(heading) ? null : `${name} has no heading ${heading}`;
}

describe('links to guides', () => {
  it.each(Object.entries(guideLinks))('%s opens a place that exists', (_, place) => {
    expect(findProblem(place)).toBeNull();
  });
});

describe.each(guides.map((guide) => [guide.name, guide] as const))('the guide %s', (name, guide) => {
  const { text, tested, tested_versions: versions, tested_limits: limits } = guide;

  it('has headings with different addresses, and only of the second level', () => {
    const headings = headingsOf(text);
    expect(new Set(headings).size).toBe(headings.length);
    expect(withoutBlocks(text)).not.toMatch(/^#(?!# )/m);
  });

  it('links only to places that exist', () => {
    const addresses = [...text.matchAll(/\]\(([^)]+)\)/g)].map(([, address = '']) => address);
    const problems = addresses
      .filter((address) => !address.startsWith('https://'))
      .map((address) => {
        const place = readGuideLink(address, name);
        return place ? findProblem(place) : `${address} is no guide`;
      });
    expect(problems.filter(Boolean)).toEqual([]);
  });

  it('says for each command where to run it', () => {
    for (const [, about = ''] of blocksOf(text)) expect(about).toMatch(/^(sh|json|text) [A-Z]/);
  });

  it('names the systems when it is marked as tested, and has limits only then', () => {
    if (tested) expect(tested).toMatch(/^\d{4}-\d\d-\d\d$/);
    expect(Boolean(versions)).toBe(Boolean(tested));
    if (limits) expect(tested).not.toBe('');
  });

  it('has no line after one that calls sudo or ssh, which could swallow it', () => {
    for (const [, about = '', block = ''] of blocksOf(text)) {
      if (!about.startsWith('sh ')) continue;
      // What stands in quotes over several lines is one command.
      const commands = block
        .trim()
        .replaceAll(/'[^']*'/g, "''")
        .split('\n')
        .map((line) => line.trim());
      expect(
        commands.slice(0, -1).filter((line) => /(^|[\s;|&(])(sudo|ssh|\$\(command -v sudo\)) /.test(line)),
      ).toEqual([]);
    }
  });

  it('has only options that install.sh knows', () => {
    const calls = [...text.matchAll(/bootstrap\/install\.sh(.*)$/gm)].map(([, options = '']) => options);
    const used = calls.flatMap((options) => options.match(/--[a-z-]+/g) ?? []);
    expect(used.filter((option) => !new RegExp(`^ *${option}\\)`, 'm').test(installer))).toEqual([]);
  });

  it('has only commands that the fleet program knows', () => {
    const program = read('bootstrap/roles/fleet_app/files/fleet');
    const used = [...text.matchAll(/sudo fleet ([a-z-]+)/g)].map(([, command = '']) => command);
    expect(used.filter((command) => !program.includes(`add_parser("${command}"`))).toEqual([]);
  });

  it('has the ports that Fleet uses', () => {
    const ports = [...text.matchAll(/ssh -p (\d+)/g)].map(([, port]) => Number(port));
    for (const port of ports) expect(port).toBe(fleetSshPort);
  });

  it('names only buttons and fields that Fleet has', () => {
    // Bold text that ends in a colon or a period is emphasis. All other bold text must be something on a screen.
    const labels = [...withoutBlocks(text).matchAll(/\*\*([^*]+)\*\*/g)]
      .map(([, label = '']) => label)
      .filter((label) => !/[:.]$/.test(label) && !labelsElsewhere.includes(label));
    const unknown = labels
      .flatMap((label) => label.split(' > '))
      .filter((label) => !label.split(exampleValues).every((part) => screens.includes(part.trim())));
    expect(unknown).toEqual([]);
  });
});

describe('the guide about the scheduled tasks', () => {
  const taskKeys = [...fleetTaskKeys, ...machineTaskKeys];
  const parts = (findGuide('scheduled-tasks')?.text ?? '').split(/^## /m).slice(1);

  it('has one part for the timezone and one for each task, in the order of the page, and no other', () => {
    const titles = taskKeys.map((key) => taskDefinitions[key].title);
    expect(parts.map((part) => part.split('\n')[0])).toEqual(['The timezone', ...titles]);
  });

  it.each(taskKeys)('is opened at the part about %s, which says what its first schedule is', (key) => {
    expect(findProblem(scheduleLinkOf(key))).toBeNull();
    const { title, first } = taskDefinitions[key];
    const timing = describeTiming(first);
    const stated = parts
      .find((part) => part.startsWith(`${title}\n`))
      ?.split('\n')
      .filter((line) => line.startsWith('**At first:**'));
    expect(stated).toEqual([`**At first:** ${first.enabled ? timing : `off. Once it is on: ${timing}`}.`]);
  });

  it.each(taskKeys)('says what happens while %s is off', (key) => {
    expect(parts.find((part) => part.startsWith(`${taskDefinitions[key].title}\n`))).toContain('**While it is off:** ');
  });
});

describe('commands that Fleet also shows', () => {
  const textOf = (name: string) => findGuide(name)?.text ?? '';

  it('are the same in the guides', () => {
    const joining = { name: 'atlas', isProxmoxNode: false };
    const node = { ...joining, isProxmoxNode: true };
    const root = { host: '<ip>', port: defaultSshPort, username: 'root' };
    expect(textOf('adding-a-new-vps')).toContain(copyKeyCommand(root, 'ed25519'));
    expect(textOf('adding-a-new-vps')).toContain(readFingerprintCommand);
    expect(textOf('machine-without-ssh')).toContain(readFingerprintCommand);
    expect(textOf('machine-without-ssh')).toContain(joinCommand(joining, '<key>'));
    expect(textOf('machine-without-ssh')).toContain(joinCommand(node, '<key>'));
    for (const command of [...joinCommandsToType(joining), ...joinCommandsToType(node)])
      expect(textOf('machine-without-ssh')).toContain(command);
    expect(textOf('machine-without-ssh')).toContain(turnOnTailscaleSshCommand);
    expect(textOf('first-run-setup').replaceAll(/^ {3}/gm, '')).toContain(tailscaleSshRule);
    expect(textOf('closing-public-ssh')).toContain(turnOffCommand('ubuntu'));
    expect(textOf('closing-public-ssh')).toContain(turnOnCommand('ubuntu'));
    expect(textOf('closing-public-ssh')).toContain(stopProgramsCommand('ubuntu'));
    expect(textOf('closing-public-ssh')).toContain(turnLingeringOnCommand('ubuntu'));
    expect(textOf('adding-a-proxmox-node')).toContain(`ts.net:${proxmoxPanelPort}`);
  });

  it('are the same as in the operations guide', () => {
    const operations = read('docs/operations.md');
    const [, nodeCommands = ''] = /```sh .*\n(pvesh [\s\S]*?)```/.exec(textOf('locked-out')) ?? [];
    expect(nodeCommands).not.toBe('');
    expect(operations).toContain(nodeCommands);
  });

  it('has the port of Fleet from the installer', () => {
    const [, port] = /DEFAULT_FLEET_PORT=(\d+)/.exec(installer) ?? [];
    expect(textOf('installing-fleet')).toContain(`ts.net:${port}`);
  });
});

describe('the list of guides', () => {
  it('needs every word of a search, in the title or the text', () => {
    expect(searchGuides('fleet-restore-ssh console').map(({ name }) => name)).toContain('locked-out');
    expect(searchGuides('nosuchword console')).toEqual([]);
    expect(searchGuides(' ')).toHaveLength(guides.length);
  });

  it('joins all guides into one file whose links stay in it', () => {
    const file = joinGuides();
    for (const { name, title } of guides) expect(file).toContain(`<a id="${name}"></a>\n\n# ${title}\n`);
    const targets = [...file.matchAll(/\]\(#([^)]+)\)/g)].map(([, name]) => name);
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) expect(findGuide(target ?? '')).toBeDefined();
    expect(file).not.toMatch(/\]\([a-z-]+\.md/);
    for (const { tested_limits: limits } of guides) if (limits) expect(file).toContain(`. ${limits}\n`);
    expect(file).toContain("In the provider's console:\n\n```sh\npvesh");
  });
});

it('opens the guide that matches each screen of a setup', () => {
  const hasHomeGateway = false;
  for (const mainRoleCode of ['app', 'pve']) {
    const atHome = { hosting: 'home', mainRoleCode, screen: 'review' } as const;
    expect(setupLinkOf({ ...atHome, hasHomeGateway })).toBe(guideLinks.withoutSsh);
    expect(setupLinkOf({ ...atHome, hasHomeGateway: true })).toBe(guideLinks.behindGateway);
  }
  const rented = { hosting: 'provider', hasHomeGateway } as const;
  expect(setupLinkOf({ ...rented, mainRoleCode: 'pve', screen: 'review' })).toBe(guideLinks.connectNode);
  const headingAt = (screen: SetupScreen) => setupLinkOf({ ...rented, mainRoleCode: 'app', screen }).heading;
  expect(setupScreens.map(headingAt)).toEqual([
    'connect-it',
    'compare-the-fingerprint',
    'compare-the-fingerprint',
    'start-it',
  ]);
});
