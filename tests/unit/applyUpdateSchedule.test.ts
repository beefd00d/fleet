import { expect, it, vi } from 'vitest';
import { schedule, sshAccess } from '../../src/server/database/schema';
import { followSavedTimezone, getTimezone, saveTimezone } from '../../src/server/timezone';
import { findUnappliedReason, saveAppliedUpdates } from '../../src/server/updatesOfMachines/automaticUpdates';
import type { JobContext } from '../../src/worker/jobContext';
import { runRoles } from '../../src/worker/setUpMachine/runRoles';
import { applyUpdateSchedule } from '../../src/worker/updates/applyUpdateSchedule';
import { createDatabase, prepareMachines } from '../testDatabase';

vi.mock(import('../../src/worker/setUpMachine/runRoles'), () => ({ runRoles: vi.fn() }));

it('writes the timezone again when the owner corrects it while the role runs', async () => {
  const database = await createDatabase();
  followSavedTimezone(database);
  const { id: machineId } = prepareMachines(database).addMachine({
    name: 'atlas',
    lifecycle: 'active',
    manageLevel: 'manage',
  });
  const wayIn = { host: '100.64.0.9', port: 5822, username: 'alex', hostKey: 'ssh-ed25519 AAAAexample' };
  database
    .insert(sshAccess)
    .values({ machineId, method: 'fleet_key', status: 'working', ...wayIn })
    .run();
  database
    .insert(schedule)
    .values({ taskKey: 'automatic_updates', machineId, cronExpression: '40 3 * * *', enabled: true })
    .run();
  const written: string[] = [];
  const corrections = ['Europe/Paris'];
  vi.mocked(runRoles).mockImplementation(() => {
    const timezone = getTimezone();
    written.push(timezone);
    const correction = corrections.pop();
    if (correction) saveTimezone(database, correction, 'owner@example.dev');
    database.transaction((transaction) =>
      saveAppliedUpdates(transaction, machineId, { isOn: true, time: '03:40', timezone }),
    );
    return Promise.resolve({} as Awaited<ReturnType<typeof runRoles>>);
  });
  const settings = { FLEET_ADMIN_USER: 'alex' };
  const context = { database, settings, job: { machineId }, log: () => undefined } as unknown as JobContext;
  await applyUpdateSchedule.steps.apply_update_schedule(context);
  expect(written).toEqual(['America/Chicago', 'Europe/Paris']);
  expect(findUnappliedReason(database, machineId)).toBeNull();
});
