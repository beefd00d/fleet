import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findForbiddenText } from './findForbiddenText';

const browserFilesDirectory = 'dist/client';
const serverFilesDirectory = 'dist/server';
const stylesheetPattern = /\/assets\/[\w.-]+\.css/g;

const findings = findForbiddenText(browserFilesDirectory);
if (findings.length > 0) {
  console.error('Server-only text is in files that the browser downloads:');
  for (const { file, text } of findings) {
    console.error(`  ${file}: ${text}`);
  }
  process.exit(1);
}
console.log(`No server-only text in ${browserFilesDirectory}`);

// The server and the browser files are built separately. When their inputs differ, such as when a build scans other
// files, the server names a stylesheet that the browser files do not have, and every page starts without styles.
const missingStylesheets = new Set<string>();
for (const file of readdirSync(serverFilesDirectory, { recursive: true, encoding: 'utf8' })) {
  if (!file.endsWith('.js')) continue;
  for (const asset of readFileSync(join(serverFilesDirectory, file), 'utf8').match(stylesheetPattern) ?? []) {
    if (!existsSync(join(browserFilesDirectory, asset))) missingStylesheets.add(asset);
  }
}
if (missingStylesheets.size > 0) {
  console.error(`The server names stylesheets that ${browserFilesDirectory} does not have:`);
  for (const asset of missingStylesheets) console.error(`  ${asset}`);
  process.exit(1);
}
console.log(`Every stylesheet that the server names is in ${browserFilesDirectory}`);
