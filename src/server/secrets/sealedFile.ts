import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { saveToDisk } from '../saveToDisk';

const algorithm = 'aes-256-gcm';
const nonceBytes = 12;
const tagBytes = 16;
const privateFolderMode = 0o700;
const privateFileMode = 0o600;

const keyOf = (secretKey: string) => Buffer.from(secretKey, 'hex');

/**
 * Writes a file that only this secret key opens. Its name is locked in, so that files cannot be swapped.
 * `saveRest` is for what belongs to it in the database. The old file stays when that fails, such as with a full disk.
 */
export function writeSealedFile(file: string, content: string, secretKey: string, saveRest?: () => void) {
  const nonce = randomBytes(nonceBytes);
  const cipher = createCipheriv(algorithm, keyOf(secretKey), nonce).setAAD(Buffer.from(basename(file)));
  const sealed = Buffer.concat([cipher.update(content, 'utf8'), cipher.final()]);
  mkdirSync(dirname(file), { recursive: true, mode: privateFolderMode });
  const newFile = `${file}.new`;
  try {
    writeFileSync(newFile, Buffer.concat([nonce, cipher.getAuthTag(), sealed]), { mode: privateFileMode });
    saveToDisk(newFile);
    saveRest?.();
    renameSync(newFile, file);
    saveToDisk(dirname(file));
  } catch (error) {
    rmSync(newFile, { force: true });
    throw error;
  }
}

/** Throws when the file is missing, changed, or was locked with another key. */
export function readSealedFile(file: string, secretKey: string): string {
  const content = readFileSync(file);
  const nonce = content.subarray(0, nonceBytes);
  const tag = content.subarray(nonceBytes, nonceBytes + tagBytes);
  const decipher = createDecipheriv(algorithm, keyOf(secretKey), nonce, { authTagLength: tagBytes })
    .setAAD(Buffer.from(basename(file)))
    .setAuthTag(tag);
  return Buffer.concat([decipher.update(content.subarray(nonceBytes + tagBytes)), decipher.final()]).toString('utf8');
}
