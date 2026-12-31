let last: Promise<unknown> = Promise.resolve();

/**
 * Runs work on DNS records after all earlier work on them has ended. The worker is one process, so this is enough to keep
 * jobs and the scheduled reading apart: a reading that began before a change would take the old value for a new one.
 */
export function oneAtATime<Value>(work: () => Promise<Value>): Promise<Value> {
  const running = last.then(work);
  last = running.catch(() => undefined);
  return running;
}
