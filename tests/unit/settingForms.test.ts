import { expect, it, vi } from 'vitest';
import { isNewSchedule, readDraft } from '../../src/components/schedules/scheduleDraft';
import { saveFormChange } from '../../src/server/savedSettings';
import type { ChangeResult, Timing } from '../../src/shared';

const timing = (values: Partial<Timing>): Timing => ({
  intervalSeconds: null,
  cronExpression: null,
  windowStart: null,
  windowEnd: null,
  ...values,
});
const daily = timing({ cronExpression: '0 8 * * *' });
const scheduleOf = (values: Partial<Parameters<typeof isNewSchedule>[0]> = {}) => ({
  machineId: null,
  offsetMinutes: 0,
  enabled: true,
  timing: daily,
  isKeptByMachine: false,
  usual: null,
  ...values,
});

it('saves a form only while what it was filled from is still there', () => {
  const save = vi.fn((): ChangeResult => ({ ok: true }));
  const change = { seen: { limit: 1, places: ['a'] }, value: { limit: 2, places: ['a'] } };
  expect(saveFormChange(change, { limit: 1, places: ['b'] }, save)).toMatchObject({ ok: false });
  expect(save).not.toHaveBeenCalled();
  expect(saveFormChange(change, { places: ['a'], limit: 1 }, save)).toEqual({ ok: true });
  expect(save).toHaveBeenCalledExactlyOnceWith(change.value);
});

it.each([
  daily,
  timing({ cronExpression: '00 08 * * *' }),
  timing({ cronExpression: '30 2 * * 1-5' }),
  timing({ cronExpression: '0 2 * * *', windowStart: 120, windowEnd: 300 }),
  timing({ intervalSeconds: 3600 }),
])('a schedule as it is saved is nothing new: %o', (saved) => {
  const seen = scheduleOf({ timing: saved });
  expect(isNewSchedule(seen, readDraft(seen))).toBe(false);
});

it('a schedule is new when its time or whether it is on differs', () => {
  const seen = scheduleOf();
  const draft = readDraft(seen);
  expect(isNewSchedule(seen, { ...draft, from: '09:00' })).toBe(true);
  expect(isNewSchedule(seen, { ...draft, from: '' })).toBe(false);
  expect(isNewSchedule(seen, { ...draft, enabled: false })).toBe(true);
  const off = scheduleOf({ enabled: false });
  expect(isNewSchedule(off, { ...draft, enabled: false, from: '09:00' })).toBe(false);
  expect(isNewSchedule(off, draft)).toBe(true);
});

it('a machine that keeps the time itself can take exactly the time of the default as its own', () => {
  const follows = scheduleOf({ machineId: 'atlas', isKeptByMachine: true });
  expect(isNewSchedule(follows, readDraft(follows))).toBe(true);
  const hasOwn = { ...follows, usual: 'Daily, at 08:00' };
  expect(isNewSchedule(hasOwn, readDraft(hasOwn))).toBe(false);
});
