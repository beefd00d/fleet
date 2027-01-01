import type { JobContext } from '../jobContext';
import { StepFailure } from '../jobContext';
import { runAsRoot, type WayIn } from '../setUpMachine/login';

const endOfSecret = 'END_OF_SECRET';
const cleanUpMilliseconds = 60_000;

/**
 * Puts a file in the memory of the machine for a role that copies it, and removes it afterwards. Through the connection, never in arguments,
 * which every user of the machine can see.
 */
export async function withSecretFile<Value>(
  context: JobContext,
  wayIn: WayIn,
  { path, content }: { path: `/run/fleet/${string}`; content: string },
  work: () => Promise<Value>,
): Promise<Value> {
  const script = `set -e\numask 077\nmkdir -p /run/fleet\ncat > ${path} <<'${endOfSecret}'\n${content}\n${endOfSecret}\n`;
  try {
    const { code, problems } = await runAsRoot(context, wayIn, { script });
    if (code !== 0) throw new StepFailure(`The token could not be put on the machine: ${problems}`);
    return await work();
  } finally {
    // The job may be cancelled, and this has to get there nevertheless.
    const cleanUp = { ...context, signal: AbortSignal.timeout(cleanUpMilliseconds) };
    const removed = await runAsRoot(cleanUp, wayIn, { script: `rm -f ${path}\n` }).catch(() => null);
    if (removed?.code !== 0) {
      context.log(`${path} could not be removed. Only root can read it, and it is gone after a restart of the machine`);
    }
  }
}
