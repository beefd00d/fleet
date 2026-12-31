import { readFileSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type Container = 'web' | 'worker';

/** What the installer always sets. The rest can be empty, so nothing may need it. */
const requiredValues: Readonly<Record<string, string>> = {
  FLEET_OWNER_LOGINS: 'owner@example.dev',
  FLEET_TIMEZONE: 'America/Chicago',
  // Nothing listens there, so no test asks GitHub.
  FLEET_RELEASES_ADDRESS: 'http://127.0.0.1:1/releases',
};

const composeFile = 'bootstrap/roles/fleet_app/files/compose.yaml';
const readLines = (file: string) => readFileSync(file, 'utf8').split('\n');
const indentOf = (line: string) => line.length - line.trimStart().length;

/** The lines below `start` that belong to it. */
function readBlock(lines: string[], start: string): string[] {
  const first = lines.findIndex((line) => line.trim() === start || line.trim().startsWith(`${start} &`));
  if (first === -1) throw new Error(`${start} is not in ${composeFile}`);
  const depth = indentOf(lines[first] ?? '');
  const below = lines.slice(first + 1);
  const end = below.findIndex((line) => line.trim() !== '' && indentOf(line) <= depth);
  return end === -1 ? below : below.slice(0, end);
}

function fillIn(value: string): string {
  const [, name, kind] = /^\$\{(\w+):([-?])\}$/.exec(value) ?? [];
  if (!name) {
    if (value.includes('${')) throw new Error(`${value} in ${composeFile} is written in a way that is not known here`);
    return value;
  }
  if (kind === '-') return '';
  const filled = requiredValues[name];
  if (filled === undefined) throw new Error(`${name} is new in ${composeFile} and needs a value here`);
  return filled;
}

const readVariables = (lines: string[]) =>
  lines.flatMap((line): [string, string][] => {
    const [, name, value] = /^\s+([A-Z_]+): (.+)$/.exec(line) ?? [];
    return name && value ? [[name, fillIn(value)]] : [];
  });

const readLastStage = (container: Container) =>
  readFileSync(`docker/${container}.Dockerfile`, 'utf8')
    .split(/^FROM /m)
    .at(-1) ?? '';

/** Fills a folder with only what the image has, as links to this checkout and its build. */
export function linkImageFiles(container: Container, directory: string) {
  for (const [, target = ''] of readLastStage(container).matchAll(/^COPY .* \.\/(\S*)$/gm)) {
    const name = target || 'package.json';
    symlinkSync(resolve(name), join(directory, name));
  }
}

function readImageVariables(container: Container): [string, string][] {
  const [, assignments = ''] = /^ENV ((?:.*\\\n)*.*)$/m.exec(readLastStage(container)) ?? [];
  return [...assignments.matchAll(/([A-Z_]+)=(\S+)/g)].map(([, name = '', value = '']) => [name, value]);
}

/** Exactly the variables that Fleet sets in this container, from its image and the Compose file. */
export function readContainerEnvironment(container: Container): Record<string, string> {
  const lines = readLines(composeFile);
  const own = readBlock(readBlock(lines, 'services:'), `${container}:`);
  const hasOwnVariables = own.some((line) => line.trim() === 'environment:');
  return Object.fromEntries([
    ...readImageVariables(container),
    ...readVariables(readBlock(lines, 'x-environment:')),
    ...(hasOwnVariables ? readVariables(readBlock(own, 'environment:')) : []),
  ]);
}
