import type { Transaction } from '../server/database/connection';
import { saveWhenPossible } from '../server/saveWhenPossible';
import type { JobContext } from './jobContext';

const retryMilliseconds = 1000;

/**
 * Saves what a step has found out or changed about the logins of a machine. With a full disk the step waits for space
 * instead of failing: without the row Fleet would use a login that the machine no longer accepts, and be locked out.
 */
export async function saveFinding({ database, signal }: JobContext, save: (transaction: Transaction) => void) {
  await saveWhenPossible(() => database.transaction(save), signal, retryMilliseconds);
  signal.throwIfAborted();
}
