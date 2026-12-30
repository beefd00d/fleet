import { rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { addSampleData } from '../../scripts/sampleData';
import { openDatabase } from '../../src/server/database/connection';
import { migrateDatabase } from '../../src/server/database/migrate';
import { seedDatabase } from '../../src/server/seed/seedDatabase';
import { backupDirectoryIn, databaseFileIn, parseWebSettings } from '../../src/server/settings';

const settings = parseWebSettings(process.env);
const dataDirectory = settings.FLEET_DATA_DIRECTORY;
rmSync(dataDirectory, { recursive: true, force: true });

const database = openDatabase(databaseFileIn(dataDirectory));
await migrateDatabase(database, {
  migrationsDirectory: settings.FLEET_MIGRATIONS_DIRECTORY,
  backupDirectory: backupDirectoryIn(dataDirectory),
});
seedDatabase(database, settings.FLEET_SEED_DIRECTORY);
addSampleData(database);
database.$client.close();

// The built server, so that the browser tests see what is shipped.
await import(pathToFileURL('dist/web/main.js').href);
