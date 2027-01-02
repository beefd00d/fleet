import { sql } from 'drizzle-orm';
import { healthyStatus } from '../shared/webHealth';
import { getDatabase } from './database';
import { describeError, writeLog } from './log';

const serviceUnavailable = 503;

/** Answers without a sign-in, so it says only whether Fleet works, never why not. The reason is in the log. */
export function checkHealth(): Response {
  try {
    getDatabase().get(sql`select 1 from machine limit 1`);
    return Response.json({ status: healthyStatus });
  } catch (error) {
    writeLog('error', 'The database does not respond', { error: describeError(error) });
    return Response.json({ status: 'failed' }, { status: serviceUnavailable });
  }
}
