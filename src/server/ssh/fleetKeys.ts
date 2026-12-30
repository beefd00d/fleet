import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { and, eq, isNull } from 'drizzle-orm';
import { fleetKeyTypes, type FleetKeyType, type MachineAccess } from '../../shared';
import type { Database, Reader } from '../database/connection';
import { fleetKey } from '../database/schema';
import { readSealedFile, writeSealedFile } from '../secrets/sealedFile';
import type { SecretSettings } from '../secrets/queuedLogins';
import { keysDirectoryIn } from '../settings';
import { fingerprintOf } from './fingerprint';

const runKeygen = promisify(execFile);
const keyArguments: Record<FleetKeyType, string[]> = {
  ed25519: ['-t', 'ed25519'],
  rsa4096: ['-t', 'rsa', '-b', '4096'],
};
const keyComment = 'fleet';
const privateFileMode = 0o600;

const fileOf = (settings: SecretSettings, type: FleetKeyType) =>
  join(keysDirectoryIn(settings.FLEET_DATA_DIRECTORY), type);

const findKey = (database: Reader, type: FleetKeyType) =>
  database
    .select()
    .from(fleetKey)
    .where(and(eq(fleetKey.type, type), isNull(fleetKey.retiredAt)))
    .get();

/**
 * Makes Fleet's SSH keys when they are missing. The files decide: a public key in the database that belongs to another
 * private one, such as after a restore on another machine, is retired. A file that cannot be opened stays as it is,
 * because the right secret key may come back.
 */
export async function makeMissingFleetKeys(database: Database, settings: SecretSettings) {
  const { FLEET_SECRET_KEY: secretKey } = settings;
  if (!secretKey) return;
  for (const type of fleetKeyTypes) {
    const file = fileOf(settings, type);
    const directory = mkdtempSync(join(tmpdir(), 'fleet-key-'));
    try {
      const keyFile = join(directory, 'key');
      if (existsSync(file)) {
        writeFileSync(keyFile, readSealedFile(file, secretKey), { mode: privateFileMode });
      } else {
        await runKeygen('ssh-keygen', [...keyArguments[type], '-q', '-N', '', '-C', keyComment, '-f', keyFile]);
        writeSealedFile(file, readFileSync(keyFile, 'utf8'), secretKey);
      }
      const { stdout } = await runKeygen('ssh-keygen', ['-y', '-f', keyFile]);
      const [algorithm, key] = stdout.trim().split(' ');
      savePublicKey(database, type, `${algorithm} ${key} ${keyComment}`);
    } finally {
      rmSync(directory, { recursive: true });
    }
  }
}

function savePublicKey(database: Database, type: FleetKeyType, publicKey: string) {
  const fingerprint = fingerprintOf(publicKey);
  if (findKey(database, type)?.fingerprint === fingerprint) return;
  database.transaction((transaction) => {
    transaction
      .update(fleetKey)
      .set({ retiredAt: new Date() })
      .where(and(eq(fleetKey.type, type), isNull(fleetKey.retiredAt)))
      .run();
    transaction
      .insert(fleetKey)
      .values({ type, publicKey, fingerprint })
      .onConflictDoUpdate({ target: fleetKey.fingerprint, set: { retiredAt: null } })
      .run();
  });
}

export function readFleetPublicKeys(database: Reader): MachineAccess['publicKeys'] {
  const [ed25519, rsa4096] = [findKey(database, 'ed25519'), findKey(database, 'rsa4096')];
  return ed25519 && rsa4096 ? { ed25519: ed25519.publicKey, rsa4096: rsa4096.publicKey } : null;
}

/** The private parts, for the time of one job. */
export function openFleetKeys(settings: SecretSettings): Record<FleetKeyType, string> {
  const { FLEET_SECRET_KEY: secretKey } = settings;
  if (!secretKey) throw new Error('FLEET_SECRET_KEY is not set');
  return {
    ed25519: readSealedFile(fileOf(settings, 'ed25519'), secretKey),
    rsa4096: readSealedFile(fileOf(settings, 'rsa4096'), secretKey),
  };
}
