import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { unwrapNotes } from '../../scripts/unwrapNotes.mjs';

const join = (...lines: string[]) => lines.join('\n');

it('makes one line of a paragraph and of a list item', () => {
  const notes = join(
    '## What changed',
    'One sentence that',
    'goes on **here',
    'too**.',
    '',
    '- An item',
    '  that goes on',
    '  - One inside',
    '    it',
    '1. First',
    '   of all',
    '',
    '   Its second paragraph',
    '   goes on',
  );
  expect(unwrapNotes(notes)).toBe(
    join(
      '## What changed',
      'One sentence that goes on **here too**.',
      '',
      '- An item that goes on',
      '  - One inside it',
      '1. First of all',
      '',
      '   Its second paragraph goes on',
    ),
  );
});

it.each([
  ['a table', join('| A | B |', '|---|---|', '| 1 | 2 |')],
  ['a block of code', join('```sh', 'one', 'two', '', '- three', '```')],
  ['a block with another mark inside', join('~~~~', '```', 'one', 'two', '~~~~')],
  ['a block that begins in a list item', join('- ```sh', '  one', '  two', '  ```', '- Next')],
  ['a table without outer lines', join('A | B', '---|---', '1 | 2', '3 | 4', '')],
  ['targets of links', join('[a]: https://example.dev/a', '[b]: https://example.dev/b')],
  ['indented code', join('Text:', '', '    one', '    two', '')],
  ['a break on purpose', join('One  ', 'two\\', 'three')],
  ['a quote', join('> One', '> two')],
  ['headings and rules', join('# One', '## Two', '---', '### Three')],
  ['the line about the setup', join('The end.', 'Machine setup: changed', '')],
])('keeps %s', (_, notes) => {
  expect(unwrapNotes(notes)).toBe(notes);
});

it('writes the notes of a release for GitHub', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'fleet-notes-'));
  try {
    const file = path.join(folder, 'notes.md');
    execFileSync('node', ['scripts/release.mjs', 'notes', '0.2.0', file]);
    const written = readFileSync(file, 'utf8');
    expect(written).toMatch(/^Machine setup: changed$/m);
    const words = (text: string) => text.split(/\s+/);
    const original = readFileSync('releases/0.2.0.md', 'utf8');
    expect(words(written)).toEqual(words(original));
    expect(written.split('\n').length).toBeLessThan(original.split('\n').length);
  } finally {
    rmSync(folder, { recursive: true });
  }
});
