import { setTimeout as wait } from 'node:timers/promises';
import { isTailscaleSsh } from '../../server/ssh/access';
import type { JobContext } from '../jobContext';
import { asRoot, loginWithFleetKey, type WayIn } from '../setUpMachine/login';
import { runSsh } from '../ssh';

const askMilliseconds = 30_000;

/**
 * Runs a fixed script as root and gives its output, or null when there was no answer. For a machine that may be away for a moment, because
 * it restarts or updates Tailscale: a failure here says nothing about the login.
 */
export async function askMachine(
  context: JobContext,
  { access, files, sudoPassword }: WayIn,
  script: string,
): Promise<string | null> {
  const { code, output, hasTimedOut } = await runSsh(context, access, files, {
    command: asRoot,
    input: `${sudoPassword ?? ''}\n${script}`,
    loginWith: isTailscaleSsh(context.database, access) ? 'tailscale_ssh' : loginWithFleetKey,
    timeoutMilliseconds: askMilliseconds,
  });
  return code === 0 && !hasTimedOut ? output : null;
}

/** Asks again until there is an answer that `read` accepts. Null when there was none until then. */
export async function askUntil<Answer>(
  { signal }: Pick<JobContext, 'signal'>,
  ask: () => Promise<Answer | null>,
  { pauseMilliseconds, until }: { pauseMilliseconds: number; until: number },
): Promise<Answer | null> {
  for (;;) {
    const answer = await ask();
    if (answer !== null || Date.now() + pauseMilliseconds > until) return answer;
    await wait(pauseMilliseconds, undefined, { signal });
  }
}
