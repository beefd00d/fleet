import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findForbiddenText } from '../../scripts/findForbiddenText';
import { createTemporaryDirectory } from '../testDatabase';

describe('findForbiddenText', () => {
  it('finds the name of a setting in any file', () => {
    const directory = createTemporaryDirectory();
    mkdirSync(join(directory, 'assets'));
    writeFileSync(join(directory, 'assets/clean.js'), 'process.env.NODE_ENV');
    expect(findForbiddenText(directory)).toEqual([]);
    writeFileSync(join(directory, 'assets/leak.js'), 'a.FLEET_OWNER_LOGINS');
    expect(findForbiddenText(directory)).toEqual([
      { file: join(directory, 'assets/leak.js'), text: 'FLEET_OWNER_LOGINS' },
    ]);
  });

  it('stops when there is nothing to search', () => {
    expect(() => findForbiddenText(createTemporaryDirectory())).toThrow(/no files/);
  });
});
