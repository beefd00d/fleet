import { spawn } from 'node:child_process';
import { openDatabase } from '../src/server/database/connection';
import { migrateDatabase } from '../src/server/database/migrate';
import { seedDatabase } from '../src/server/seed/seedDatabase';
import { backupDirectoryIn, databaseFileIn, parseWebSettings } from '../src/server/settings';
import { addSampleData } from './sampleData';

const developmentLogin = 'owner@example.dev';

const environment = {
  FLEET_OWNER_LOGINS: developmentLogin,
  FLEET_DEVELOPMENT_LOGIN: developmentLogin,
  ...process.env,
  NODE_ENV: 'development',
};
const settings = parseWebSettings(environment);
const processEnvironment = { FLEET_SOCKET_DIRECTORY: settings.FLEET_DATA_DIRECTORY, ...environment };

const database = openDatabase(databaseFileIn(settings.FLEET_DATA_DIRECTORY));
await migrateDatabase(database, {
  migrationsDirectory: settings.FLEET_MIGRATIONS_DIRECTORY,
  backupDirectory: backupDirectoryIn(settings.FLEET_DATA_DIRECTORY),
});
seedDatabase(database, settings.FLEET_SEED_DIRECTORY);
addSampleData(database);
database.$client.close();

const processes = [
  spawn('vite', ['dev', '--port', String(settings.FLEET_PORT), '--strictPort'], {
    stdio: 'inherit',
    env: processEnvironment,
  }),
  spawn('tsx', ['watch', '--clear-screen=false', 'src/worker/main.ts'], { stdio: 'inherit', env: processEnvironment }),
];

const stopAll = () => processes.forEach((child) => child.kill('SIGTERM'));
process.on('SIGINT', stopAll);
process.on('SIGTERM', stopAll);
// One without the other looks like it works, so both end together.
processes.forEach((child) => child.on('exit', stopAll));
