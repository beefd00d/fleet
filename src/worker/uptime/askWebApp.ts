import { request as requestHttp } from 'node:http';
import { healthPath, healthyStatus } from '../../shared/webHealth';

const answerLimitMilliseconds = 5_000;
const longestAnswer = 200;
const success = 200;

function saysHealthy(text: string): boolean {
  try {
    return (JSON.parse(text) as { status?: unknown } | null)?.status === healthyStatus;
  } catch {
    return false;
  }
}

/** Returns what is wrong, or null when the web app answers and can read the database. Asks once and never throws. */
export function askWebApp(socketFile: string, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    const request = requestHttp({
      socketPath: socketFile,
      path: healthPath,
      agent: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(answerLimitMilliseconds)]),
    });
    const end = (problem: string | null) => {
      resolve(problem);
      request.destroy();
    };
    const endWithoutAnswer = () => end('The web app did not respond');
    request.once('response', (response) => {
      const status = response.statusCode ?? 0;
      let text = '';
      const judge = () =>
        end(status === success && saysHealthy(text) ? null : `The web app is not working (HTTP ${status})`);
      response.setEncoding('utf8');
      response.on('data', (part: string) => {
        text += part;
        if (text.length > longestAnswer) judge();
      });
      response.once('end', judge);
      response.once('error', endWithoutAnswer);
    });
    request.on('error', endWithoutAnswer);
    // An answer that switches the protocol (101) ends with this event alone.
    request.once('close', endWithoutAnswer);
    request.end();
  });
}
