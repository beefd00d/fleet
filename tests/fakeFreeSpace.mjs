import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

// Loaded before a process of Fleet, which then sees as many free bytes as the file says. Only a machine of its own can
// have a disk that is really full: see "A full disk" in docs/testing.md.
fs.statfsSync = () => ({
  bavail: Number(fs.readFileSync(process.env.FAKE_FREE_SPACE_FILE, 'utf8')),
  bsize: 1,
  files: 1,
  ffree: 1,
});
syncBuiltinESMExports();
