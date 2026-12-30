import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hiddenText, hideSecrets } from '../../src/server/secrets/hideSecrets';
import {
  eraseForgottenLogins,
  eraseQueuedLogin,
  queueLogin,
  readQueuedLogin,
} from '../../src/server/secrets/queuedLogins';
import { readSealedFile, writeSealedFile } from '../../src/server/secrets/sealedFile';
import type { Login } from '../../src/shared';
import { createTemporaryDirectory } from '../testDatabase';

const secretKey = 'a1'.repeat(32);
const otherKey = 'b2'.repeat(32);

describe('a sealed file', () => {
  it('opens only with its key, under its name and unchanged', () => {
    const file = join(createTemporaryDirectory(), 'keys', 'ed25519');
    writeSealedFile(file, 'the content', secretKey);
    expect(readSealedFile(file, secretKey)).toBe('the content');
    expect(readFileSync(file).includes('the content')).toBe(false);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(() => readSealedFile(file, otherKey)).toThrow();

    renameSync(file, `${file}-moved`);
    expect(() => readSealedFile(`${file}-moved`, secretKey)).toThrow();
    renameSync(`${file}-moved`, file);
    const content = readFileSync(file);
    content[content.length - 1] = (content.at(-1) ?? 0) ^ 1;
    writeFileSync(file, content);
    expect(() => readSealedFile(file, secretKey)).toThrow();
  });
});

describe('a queued login', () => {
  const login: Login = { method: 'password', password: 'correct horse', sudoPassword: null };

  it('can be read until it is erased, and is never on the disk in plain text', () => {
    const settings = { FLEET_DATA_DIRECTORY: createTemporaryDirectory(), FLEET_SECRET_KEY: secretKey };
    queueLogin(settings, 'job', login);
    queueLogin(settings, 'forgotten', login);
    expect(readQueuedLogin(settings, 'job')).toEqual(login);
    const directory = join(settings.FLEET_DATA_DIRECTORY, 'queued-logins');
    expect(readFileSync(join(directory, 'job')).includes('correct horse')).toBe(false);
    eraseForgottenLogins(settings, ['job']);
    expect(readdirSync(directory)).toEqual(['job']);
    eraseQueuedLogin(settings, 'job');
    expect(readQueuedLogin(settings, 'job')).toBeNull();
  });
});

describe('hideSecrets', () => {
  it('hides known secrets, the longer one first', () => {
    expect(hideSecrets('a hunter2-long b hunter2 c', ['hunter2', '', 'hunter2-long'])).toBe(
      `a ${hiddenText} b ${hiddenText} c`,
    );
  });

  it.each([
    ['tskey-auth-kExample1CNTRL-abcdefgh', hiddenText],
    ['https://user:pass@example.dev/path', `https://${hiddenText}@example.dev/path`],
    ['run --password hunter2 now', `run --password ${hiddenText} now`],
    ['DB_PASSWORD="two words" next', `DB_PASSWORD=${hiddenText} next`],
    ['Authorization: Bearer abc', `Authorization: ${hiddenText}`],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA', hiddenText],
  ])('hides what looks like a secret in %s', (text, expected) => {
    expect(hideSecrets(text, [])).toBe(expected);
  });

  it('is quick with one very long word', () => {
    const start = performance.now();
    hideSecrets('a'.repeat(1_000_000), []);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it.each([
    'changed  user : Set a generated password for the console',
    'ok       sshd : Turn off PasswordAuthentication',
    'The fingerprint is SHA256:uNiVztksCsDhcc0u9e8BrJXVlDZbV3c8pVvFq1s2t3u',
    'https://download.docker.com/linux/ubuntu noble',
  ])('leaves alone: %s', (text) => {
    expect(hideSecrets(text, [])).toBe(text);
  });
});
