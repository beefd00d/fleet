import { expect } from 'vitest';
import type { Reader } from '../src/server/database/connection';
import { notification } from '../src/server/database/schema';
import { readPanel } from '../src/server/notifications/panel';

/** Each message that is in the outbox can be read in the panel: one line that says what it is, the text, the moment and the machine. */
export function expectReadableEntries(database: Reader, titles: RegExp[]) {
  const rows = database.select().from(notification).all();
  const { entries } = readPanel(database);
  expect(entries).toHaveLength(rows.length);
  for (const title of titles) expect(entries.map((entry) => entry.title)).toContainEqual(expect.stringMatching(title));
  for (const entry of entries) {
    const row = rows.find(({ id }) => id === entry.id);
    expect(entry.title).toMatch(/^\S.*\S$/);
    // What is still open is shown from the findings, and not a second time from the text.
    expect([entry.body, ...entry.openFindings.map(({ text }) => text)].join('').trim()).not.toBe('');
    expect(entry.at).toMatch(/20\d\d/);
    expect(entry.machine?.id ?? null).toBe(row?.machineId);
    expect(entry.machine?.name).not.toBe('');
  }
}
