import { findForbiddenText } from './findForbiddenText';

const browserFilesDirectory = 'dist/client';

const findings = findForbiddenText(browserFilesDirectory);
if (findings.length > 0) {
  console.error('Server-only text is in files that the browser downloads:');
  for (const { file, text } of findings) {
    console.error(`  ${file}: ${text}`);
  }
  process.exit(1);
}
console.log(`No server-only text in ${browserFilesDirectory}`);
