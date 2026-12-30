import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getWebSettings } from '../settings';

export interface NameWords {
  /** The mnemonic word list, which new names come from. */
  words: readonly string[];
  /** Words that are never suggested, although the owner may type them. */
  reserved: ReadonlySet<string>;
}

export function readNameWords(seedDirectory: string): NameWords {
  return {
    words: readLines(join(seedDirectory, 'words.txt')),
    reserved: new Set(readLines(join(seedDirectory, 'reserved-words.txt'))),
  };
}

let nameWords: NameWords | undefined;

/** The words of the running web process. They only change with a new version of Fleet. */
export function getNameWords(): NameWords {
  return (nameWords ??= readNameWords(getWebSettings().FLEET_SEED_DIRECTORY));
}

const readLines = (file: string) =>
  readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
