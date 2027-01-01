import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { copyDamagedDatabase, restoreBackup } from '../server/backups/backups';
import { openDatabase } from '../server/database/connection';
import { backUpDatabase } from '../server/database/migrate';
import { isDiskFull } from '../server/disk';
import { isJobRunning } from '../server/jobs/runningJobs';
import { describeError } from '../server/log';
import { describeLogDelivery } from '../server/logServers/describeLogDelivery';
import { backupDirectoryIn, databaseFileIn, parseWorkerSettings } from '../server/settings';
import { diskFullProblem } from '../shared';

// For the `fleet` command on the machine, which runs this in a container of its own:
//   node dist/web/database.js backup <reason>   prints the name of the backup
//   node dist/web/database.js restore <name>    only while Fleet is stopped
//   node dist/web/database.js copy-damaged      for a database that `backup` cannot read. Prints the name
//   node dist/web/database.js check-idle        prints busy while a job is running, otherwise idle
// For install.sh --logs, in the container that runs:
//   node dist/web/database.js log-delivery      prints "server <address>" for each log server, then "token <token that may only send>"
/** Opening a missing database would create an empty one, and a backup of that would look like a good one. */
function openExistingDatabase(dataDirectory: string) {
  const databaseFile = databaseFileIn(dataDirectory);
  if (!existsSync(databaseFile)) {
    throw new Error(`There is no database in ${dataDirectory}`);
  }
  return openDatabase(databaseFile);
}

async function run([command, value]: string[]) {
  const settings = parseWorkerSettings(process.env);
  const { FLEET_DATA_DIRECTORY: dataDirectory } = settings;
  if (command === 'backup' && value) {
    const database = openExistingDatabase(dataDirectory);
    try {
      console.log(basename(await backUpDatabase(database.$client, backupDirectoryIn(dataDirectory), value)));
    } finally {
      database.$client.close();
    }
  } else if (command === 'restore' && value) {
    restoreBackup(dataDirectory, value);
  } else if (command === 'copy-damaged') {
    console.log(copyDamagedDatabase(dataDirectory));
  } else if (command === 'check-idle') {
    const database = openExistingDatabase(dataDirectory);
    try {
      console.log(isJobRunning(database) ? 'busy' : 'idle');
    } finally {
      database.$client.close();
    }
  } else if (command === 'log-delivery') {
    const database = openExistingDatabase(dataDirectory);
    try {
      describeLogDelivery(database, settings).forEach((line) => console.log(line));
    } finally {
      database.$client.close();
    }
  } else {
    throw new Error('Use "backup <reason>", "restore <name>", "copy-damaged", "check-idle" or "log-delivery"');
  }
}

run(process.argv.slice(2)).catch((error: unknown) => {
  console.error(isDiskFull(error) ? diskFullProblem : describeError(error));
  process.exitCode = 1;
});
