import { readLimitedText } from '../../server/integrations/limitedText';
import type { LogServer } from '../../shared';

const answerMilliseconds = 10_000;
const mostAnswerBytes = 4 * 1024 * 1024;
const metricsPath = '/store/metrics';

/** What VictoriaLogs says about itself, or null when it does not respond. */
export async function askMetrics(
  { address, port }: LogServer,
  readToken: string,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const response = await fetch(`http://${address}:${port}${metricsPath}`, {
      headers: { Authorization: `Bearer ${readToken}` },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(answerMilliseconds)]),
    });
    if (response.ok) return await readLimitedText(response, mostAnswerBytes);
    await response.body?.cancel();
  } catch {
    signal.throwIfAborted();
  }
  return null;
}

/** Adds up every metric with this name, whatever its labels say. Null when there is none. `label` leaves out the others. */
export function readMetric(text: string, name: string, label = ''): number | null {
  const values = text
    .split('\n')
    .filter((line) => (line.startsWith(`${name}{`) || line.startsWith(`${name} `)) && line.includes(label))
    .map((line) => Number(line.slice(line.lastIndexOf(' ') + 1)));
  if (values.length === 0 || values.some((value) => !Number.isFinite(value) || value < 0)) return null;
  return values.reduce((sum, value) => sum + value, 0);
}
