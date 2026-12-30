import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { webSettingsSchema, workerSettingsSchema } from '../src/server/settings';

// Present in every React build, where it is replaced or harmless.
const settingsAllowedInBrowser: readonly string[] = ['NODE_ENV'];

// Names that only occur in server code. Settings are added by themselves, so a new secret is covered at once.
const serverOnlyText = ['better-sqlite3', 'tailscale-user-login', 'foreign_keys', 'PRIVATE KEY-----'];

const forbiddenText = [
  ...Object.keys({ ...webSettingsSchema.shape, ...workerSettingsSchema.shape }).filter(
    (name) => !settingsAllowedInBrowser.includes(name),
  ),
  ...serverOnlyText,
];

export interface Finding {
  file: string;
  text: string;
}

/** Looks for the names of settings and other server-only text in every file below a folder. */
export function findForbiddenText(directory: string): Finding[] {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  if (files.length === 0) {
    throw new Error(`There are no files in ${directory}. Run "pnpm build" first`);
  }
  return files.flatMap((entry) => {
    const file = join(entry.parentPath, entry.name);
    const content = readFileSync(file, 'utf8');
    return forbiddenText.filter((text) => content.includes(text)).map((text) => ({ file, text }));
  });
}
