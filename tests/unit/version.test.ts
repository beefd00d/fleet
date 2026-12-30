import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { getCurrentVersion } from '../../src/server/updates/updates';

it('is the version that a new installation gets, and has notes', () => {
  expect(readFileSync('bootstrap/VERSION', 'utf8').trim()).toBe(getCurrentVersion());
  expect(readFileSync(`releases/${getCurrentVersion()}.md`, 'utf8')).toContain('## What changed');
});
