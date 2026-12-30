import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findForbiddenText } from './findForbiddenText';

const browserFilesDirectory = 'dist/client';
const serverFilesDirectory = 'dist/server';

const findings = findForbiddenText(browserFilesDirectory);
if (findings.length > 0) {
  console.error('Server-only text is in files that the browser downloads:');
  for (const { file, text } of findings) {
    console.error(`  ${file}: ${text}`);
  }
  process.exit(1);
}
// The browser and the server are built one after the other, and a difference between them gives the files other names.
const missingStyles = readdirSync(serverFilesDirectory, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.js'))
  .flatMap((file) => readFileSync(join(serverFilesDirectory, file), 'utf8').match(/\/assets\/[\w.-]+\.css/g) ?? [])
  .filter((style) => !existsSync(join(browserFilesDirectory, style)));
if (missingStyles.length > 0) {
  console.error(`Pages ask for styles that do not exist: ${missingStyles.join(', ')}`);
  process.exit(1);
}
console.log(`No server-only text in ${browserFilesDirectory}`);
