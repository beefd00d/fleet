import { openDatabase } from '../src/server/database/connection';
import { migrateDatabase } from '../src/server/database/migrate';
import { backupDirectoryIn, databaseFileIn, parseWorkerSettings } from '../src/server/settings';

const settings = parseWorkerSettings(process.env);
const database = openDatabase(databaseFileIn(settings.FLEET_DATA_DIRECTORY));
try {
  const { applied, backupFile } = await migrateDatabase(database, {
    migrationsDirectory: settings.FLEET_MIGRATIONS_DIRECTORY,
    backupDirectory: backupDirectoryIn(settings.FLEET_DATA_DIRECTORY),
  });
  console.log(`Applied ${applied} migrations.${backupFile ? ` The copy from before is ${backupFile}` : ''}`);
} finally {
  database.$client.close();
}
