import { basename } from 'node:path';
import { restoreBackup } from '../server/backups/backups';
import { openDatabase } from '../server/database/connection';
import { backUpDatabase } from '../server/database/migrate';
import { describeError } from '../server/log';
import { backupDirectoryIn, databaseFileIn, parseWorkerSettings } from '../server/settings';
import { isJobRunning } from '../server/updates/updates';

// For the `fleet` command on the machine, which runs this in a container of its own:
//   node dist/web/database.js backup <reason>   prints the name of the backup
//   node dist/web/database.js restore <name>    only while Fleet is stopped
//   node dist/web/database.js check-idle        fails while a job is running
async function run([command, value]: string[]) {
  const { FLEET_DATA_DIRECTORY: dataDirectory } = parseWorkerSettings(process.env);
  if (command === 'backup' && value) {
    const database = openDatabase(databaseFileIn(dataDirectory));
    try {
      console.log(basename(await backUpDatabase(database.$client, backupDirectoryIn(dataDirectory), value)));
    } finally {
      database.$client.close();
    }
  } else if (command === 'restore' && value) {
    restoreBackup(dataDirectory, value);
  } else if (command === 'check-idle') {
    const database = openDatabase(databaseFileIn(dataDirectory));
    try {
      if (isJobRunning(database)) {
        throw new Error('A job is running. Try again when it has finished');
      }
    } finally {
      database.$client.close();
    }
  } else {
    throw new Error('Use "backup <reason>", "restore <name>" or "check-idle"');
  }
}

run(process.argv.slice(2)).catch((error: unknown) => {
  console.error(describeError(error));
  process.exitCode = 1;
});
