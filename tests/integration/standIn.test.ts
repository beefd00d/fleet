import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openDatabase } from '../../src/server/database/connection';
import { machine } from '../../src/server/database/schema';
import { databaseFileIn } from '../../src/server/settings';
import { signedHeaders, startFleet } from '../startFleet';
import { addManyMachines } from '../end-to-end/manyMachines';

it('plays no setup in production', async () => {
  const fleet = await startFleet();
  try {
    const database = openDatabase(databaseFileIn(fleet.dataDirectory));
    addManyMachines(database);
    const [draft] = database.select({ id: machine.id }).from(machine).where(eq(machine.lifecycle, 'draft')).all();
    database.$client.close();
    const page = await fetch(`${fleet.address}/machines/${draft?.id}/setup`, { headers: signedHeaders });
    expect(page.status).toBe(200);
    const text = await page.text();
    expect(text).toContain('This version of Fleet cannot set up machines yet');
    expect(text).not.toContain('id="connection_port"');
  } finally {
    await fleet.stop();
  }
});
